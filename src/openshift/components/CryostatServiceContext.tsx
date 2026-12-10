/*
 * Copyright The Cryostat Authors.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { ChartContext, Controllers } from '@app/Dashboard/Charts/context';
import { JFRMetricsChartController } from '@app/Dashboard/Charts/jfr/JFRMetricsChartController';
import { MBeanMetricsChartController } from '@app/Dashboard/Charts/mbean/MBeanMetricsChartController';
import { ApiService } from '@app/Shared/Services/Api.service';
import { Capabilities } from '@app/Shared/Services/Capabilities';
import { HeapDumpReportService } from '@app/Shared/Services/HeapDumpReport.service';
import { LoginService } from '@app/Shared/Services/Login.service';
import { NotificationChannel } from '@app/Shared/Services/NotificationChannel.service';
import { NotificationsInstance } from '@app/Shared/Services/Notifications.service';
import { ReportService } from '@app/Shared/Services/Report.service';
import { CryostatContext, ServiceContext, Services } from '@app/Shared/Services/Services';
import { SettingsService } from '@app/Shared/Services/Settings.service';
import { TargetService } from '@app/Shared/Services/Target.service';
import { TargetAliasService } from '@app/Shared/Services/TargetAlias.service';
import { TargetsService } from '@app/Shared/Services/Targets.service';
import { pluginServices } from '@console-plugin/services/PluginContext';
import {
  checkAccess,
  consoleFetch,
  k8sGet,
  K8sResourceCommon,
  useActiveNamespace,
  useK8sModel,
  useK8sWatchResource,
  useK8sWatchResources,
} from '@openshift-console/dynamic-plugin-sdk';
import * as React from 'react';
import { Observable, of } from 'rxjs';

export const SESSIONSTORAGE_SVC_NS_KEY = 'cryostat-svc-ns';
export const SESSIONSTORAGE_SVC_NAME_KEY = 'cryostat-svc-name';

export type CryostatService = {
  name: string;
  namespace: string;
};

export const NO_INSTANCE: CryostatService = {
  name: '',
  namespace: '',
};

export interface CryostatServiceContextValue {
  service: CryostatService;
  serviceContext: Services;
  chartContext: Controllers;
  capabilities: Capabilities;
  routeUrl: string;
  instances: K8sResourceCommon[];
  instancesLoaded: boolean;
  instancesErr: unknown;
  /**
   * Namespaces that were left out of `instances` while listing across all projects, either because
   * the user may not list or watch Services there or because the watch there is failing.
   */
  skippedNamespaces: string[];
  noSelection: boolean;
  enableRoute: boolean;
  searchNamespace: string;
  /**
   * Declares that a consumer needs the instance list. Returns the matching release function. While no
   * consumer holds the list, the per-namespace discovery used for users without cluster-wide access is
   * not running.
   */
  acquireInstances: () => () => void;
  onSelectInstance: (svc: CryostatService) => void;
  openCryostatRoute: () => void;
}

export const CryostatServiceContext = React.createContext<CryostatServiceContextValue | null>(null);

const ALL_NS = '#ALL_NS#';

const SERVICE_GVK = { group: '', kind: 'Service', version: 'v1' };
const PROJECT_GVK = { group: 'project.openshift.io', kind: 'Project', version: 'v1' };
const CRYOSTAT_SELECTOR = {
  matchLabels: {
    'app.kubernetes.io/part-of': 'cryostat',
    'app.kubernetes.io/component': 'cryostat',
  },
};

const EMPTY_INSTANCES: K8sResourceCommon[] = [];
const EMPTY_NAMESPACES: string[] = [];

const FAN_OUT_GRACE_MS = 5000;
const PROJECT_DEBOUNCE_MS = 500;

/**
 * - single: a specific namespace is selected
 * - pending: all projects selected, cluster-wide access not yet determined
 * - cluster: all projects selected, user may list and watch Services cluster-wide (admin user)
 * - fanout: all projects selected, user must be served per namespace
 */
type DiscoveryMode = 'single' | 'pending' | 'cluster' | 'fanout';
type ClusterAccess = 'pending' | 'allowed' | 'denied';

export const isForbidden = (err: unknown): boolean => {
  const e = err as { code?: number; response?: { status?: number }; json?: { code?: number } } | undefined;
  return e?.code === 403 || e?.response?.status === 403 || e?.json?.code === 403;
};

function sameArray<T>(a: T[] | null, b: T[] | null): boolean {
  return a === b || (!!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]));
}

/**
 * Returns the previous array instance while the contents are unchanged, so that consumers memoizing
 * on identity are not invalidated by equal results.
 */
function useStableArray<T>(next: T[]): T[] {
  const ref = React.useRef(next);
  if (!sameArray(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

/**
 * Resolves whether the user may both list and watch Services, in the given namespace or cluster-wide
 * when none is given. A failed review is treated as allowed so that the server remains the authority.
 * Never rejects.
 */
const checkServiceAccess = (namespace?: string): Promise<boolean> =>
  Promise.all(
    (['list', 'watch'] as const).map((verb) =>
      checkAccess({ group: '', resource: 'services', verb, namespace }).then(
        (review) => review?.status?.allowed ?? false,
        () => true,
      ),
    ),
  ).then((results) => results.every(Boolean));

const serviceWatch = (namespace?: string) => ({
  isList: true,
  namespaced: true,
  namespace,
  groupVersionKind: SERVICE_GVK,
  selector: CRYOSTAT_SELECTOR,
});

const pluginContext = (svc: CryostatService): CryostatContext => ({
  url: (path?: string): Observable<string> => pluginServices.plugin.proxyUrl(`upstream/${path}`),
  headers: (init?: HeadersInit) => {
    const headers = new Headers(init);
    if (svc.namespace && svc.name) {
      headers.set('CRYOSTAT-SVC-NS', svc.namespace);
      headers.set('CRYOSTAT-SVC-NAME', svc.name);
    }
    return of(headers);
  },
});

const wrappedConsoleFetch: typeof consoleFetch = (url, options, timeout) => {
  if (options?.headers instanceof Headers) {
    const plain: Record<string, string> = {};
    options.headers.forEach((v, k) => {
      plain[k] = v;
    });
    options = { ...options, headers: plain };
  }
  return consoleFetch(url, options, timeout);
};

const buildServices = (svc: CryostatService): Services => {
  const ctx = pluginContext(svc);
  const target = new TargetService();
  const settings = new SettingsService();
  const api = new ApiService(ctx, target, NotificationsInstance, wrappedConsoleFetch, false);
  const login = new LoginService(api, settings);
  const notificationChannel = new NotificationChannel(ctx, NotificationsInstance, login);
  const reports = new ReportService(ctx, NotificationsInstance, notificationChannel);
  const targets = new TargetsService(api, NotificationsInstance, notificationChannel);
  const targetAlias = new TargetAliasService(api);
  const heapDumpReports = new HeapDumpReportService(ctx, notificationChannel, wrappedConsoleFetch);
  return { target, targets, reports, api, notificationChannel, settings, login, targetAlias, heapDumpReports };
};

const buildChartControllers = (svcs: Services): Controllers => ({
  jfrController: new JFRMetricsChartController(svcs.api, svcs.target, svcs.notificationChannel, svcs.settings),
  mbeanController: new MBeanMetricsChartController(svcs.api, svcs.target, svcs.settings),
});

export function useCryostatServiceContextValue(): CryostatServiceContextValue {
  const [namespace] = useActiveNamespace();
  const searchNamespace = namespace;

  const [service, setService] = React.useState<CryostatService>(() => {
    const ns = sessionStorage.getItem(SESSIONSTORAGE_SVC_NS_KEY);
    const name = sessionStorage.getItem(SESSIONSTORAGE_SVC_NAME_KEY);
    return ns && name ? { namespace: ns, name } : NO_INSTANCE;
  });

  const isAllNs = searchNamespace === ALL_NS;

  const [consumers, setConsumers] = React.useState(0);
  const [gateOpen, setGateOpen] = React.useState(false);

  const acquireInstances = React.useCallback(() => {
    let released = false;
    setConsumers((c) => c + 1);
    return () => {
      if (released) {
        return;
      }
      released = true;
      setConsumers((c) => c - 1);
    };
  }, []);

  React.useEffect(() => {
    if (consumers > 0) {
      setGateOpen(true);
      return;
    }
    const timer = setTimeout(() => setGateOpen(false), FAN_OUT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [consumers]);

  const [clusterAccess, setClusterAccess] = React.useState<ClusterAccess>('pending');
  const [clusterWatchForbidden, setClusterWatchForbidden] = React.useState(false);

  React.useEffect(() => {
    if (!isAllNs) {
      return;
    }
    let cancelled = false;
    checkServiceAccess().then((allowed) => {
      if (!cancelled) {
        setClusterAccess(allowed ? 'allowed' : 'denied');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isAllNs]);

  let mode: DiscoveryMode;
  if (!isAllNs) {
    mode = 'single';
  } else if (clusterAccess === 'pending') {
    mode = 'pending';
  } else if (clusterAccess === 'denied' || clusterWatchForbidden) {
    mode = 'fanout';
  } else {
    mode = 'cluster';
  }
  const fanoutActive = mode === 'fanout' && gateOpen;

  const [singleData, singleLoaded, singleErr] = useK8sWatchResource<K8sResourceCommon[]>(
    mode === 'single' ? serviceWatch(searchNamespace) : mode === 'cluster' ? serviceWatch() : null,
  );
  const clusterForbiddenNow = mode === 'cluster' && isForbidden(singleErr);

  React.useEffect(() => {
    if (clusterForbiddenNow) {
      setClusterWatchForbidden(true);
    }
  }, [clusterForbiddenNow]);

  const [projects, projectsLoaded, projectsErr] = useK8sWatchResource<K8sResourceCommon[]>(
    fanoutActive ? { isList: true, groupVersionKind: PROJECT_GVK } : null,
  );

  const lastProjectNamesRef = React.useRef<string[]>(EMPTY_NAMESPACES);
  const projectNames = useStableArray(
    React.useMemo(() => {
      const list = projects ?? [];
      if (projectsErr && list.length === 0) {
        return lastProjectNamesRef.current;
      }
      const names = list
        .map((p) => p?.metadata?.name)
        .filter((n): n is string => !!n)
        .sort();
      lastProjectNamesRef.current = names;
      return names;
    }, [projects, projectsErr]),
  );

  const projectsUsable = projectNames.length > 0 || (projectsLoaded && !projectsErr);

  const [debouncedNames, setDebouncedNames] = React.useState<string[] | null>(null);
  React.useEffect(() => {
    if (!fanoutActive) {
      setDebouncedNames(null);
      return;
    }
    if (!projectsUsable) {
      return;
    }
    const apply = () => setDebouncedNames((prev) => (sameArray(prev, projectNames) ? prev : projectNames));
    if (debouncedNames === null) {
      apply();
      return;
    }
    const timer = setTimeout(apply, PROJECT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [fanoutActive, projectsUsable, projectNames, debouncedNames]);

  const [checked, setChecked] = React.useState<{ names: string[]; allowed: string[] } | null>(null);
  const [forbiddenNs, setForbiddenNs] = React.useState<string[]>(EMPTY_NAMESPACES);

  React.useEffect(() => {
    if (!debouncedNames) {
      setChecked(null);
      setForbiddenNs((prev) => (prev.length === 0 ? prev : EMPTY_NAMESPACES));
      return;
    }
    let cancelled = false;
    Promise.all(debouncedNames.map((ns) => checkServiceAccess(ns).then((ok) => ({ ns, ok })))).then((results) => {
      if (cancelled) {
        return;
      }
      setChecked({ names: debouncedNames, allowed: results.filter((r) => r.ok).map((r) => r.ns) });
      setForbiddenNs((prev) => {
        const next = prev.filter((ns) => debouncedNames.indexOf(ns) >= 0);
        return sameArray(prev, next) ? prev : next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [debouncedNames]);

  const watchKeys = useStableArray(
    React.useMemo(
      () => (fanoutActive && checked ? checked.allowed.filter((ns) => forbiddenNs.indexOf(ns) < 0) : EMPTY_NAMESPACES),
      [fanoutActive, checked, forbiddenNs],
    ),
  );

  const serviceWatches = React.useMemo(() => {
    const watches: Record<string, ReturnType<typeof serviceWatch>> = {};
    watchKeys.forEach((ns) => {
      watches[ns] = serviceWatch(ns);
    });
    return watches;
  }, [watchKeys]);

  const serviceResults = useK8sWatchResources<Record<string, K8sResourceCommon[]>>(serviceWatches);

  const lastGoodRef = React.useRef<Record<string, K8sResourceCommon[]>>({});
  const fanout = React.useMemo(() => {
    const lastGood = lastGoodRef.current;
    Object.keys(lastGood).forEach((ns) => {
      if (watchKeys.indexOf(ns) < 0) {
        delete lastGood[ns];
      }
    });
    const forbidden: string[] = [];
    const failing: string[] = [];
    const items: K8sResourceCommon[] = [];
    const enumerated: string[] = [];
    let settled = true;
    watchKeys.forEach((ns) => {
      const result = serviceResults[ns];
      const loadError = result?.loadError;
      if (loadError && isForbidden(loadError)) {
        forbidden.push(ns);
        delete lastGood[ns];
        return;
      }
      if (loadError) {
        failing.push(ns);
      } else if (result?.loaded && Array.isArray(result.data)) {
        lastGood[ns] = result.data;
      }
      if (!result?.loaded && !loadError) {
        settled = false;
      }
      if (!loadError && result?.loaded && Array.isArray(result.data)) {
        enumerated.push(ns);
      }
      items.push(...(lastGood[ns] ?? []));
    });
    items.sort(
      (a, b) =>
        (a.metadata?.namespace ?? '').localeCompare(b.metadata?.namespace ?? '') ||
        (a.metadata?.name ?? '').localeCompare(b.metadata?.name ?? ''),
    );
    return { items, forbidden, failing, enumerated, settled };
  }, [serviceResults, watchKeys]);

  const enumeratedNamespaces = useStableArray(fanout.enumerated);

  /**
   * Whether a missing instance in the given namespace is evidence that it no longer exists. Outside
   * the per-namespace fan-out the list is complete, so always. In the fan-out, only when that
   * namespace was successfully listed, or is not among the current visible Projects at all.
   */
  const canConfirmAbsence = React.useCallback(
    (ns: string): boolean =>
      mode !== 'fanout' || enumeratedNamespaces.indexOf(ns) >= 0 || (projectsUsable && projectNames.indexOf(ns) < 0),
    [mode, enumeratedNamespaces, projectsUsable, projectNames],
  );

  React.useEffect(() => {
    if (fanout.forbidden.length === 0) {
      return;
    }
    setForbiddenNs((prev) => {
      const next = prev.slice();
      fanout.forbidden.forEach((ns) => {
        if (next.indexOf(ns) < 0) {
          next.push(ns);
        }
      });
      next.sort();
      return sameArray(prev, next) ? prev : next;
    });
  }, [fanout.forbidden]);

  const fanoutSettled = !!checked && projectsUsable && fanout.settled;
  const [fanoutReady, setFanoutReady] = React.useState(false);
  React.useEffect(() => {
    setFanoutReady(fanoutActive && (fanoutReady || fanoutSettled));
  }, [fanoutActive, fanoutSettled, fanoutReady]);

  const skippedNamespaces = useStableArray(
    React.useMemo(() => {
      if (!fanoutActive || !checked) {
        return EMPTY_NAMESPACES;
      }
      const skipped = checked.names.filter((ns) => checked.allowed.indexOf(ns) < 0);
      forbiddenNs.concat(fanout.failing).forEach((ns) => {
        if (skipped.indexOf(ns) < 0) {
          skipped.push(ns);
        }
      });
      return skipped.sort();
    }, [fanoutActive, checked, forbiddenNs, fanout.failing]),
  );

  let rawInstances: K8sResourceCommon[];
  let instancesLoaded: boolean;
  let instancesErr: unknown;
  if (mode === 'fanout') {
    rawInstances = fanoutActive ? fanout.items : EMPTY_INSTANCES;
    instancesLoaded = fanoutActive && (fanoutReady || fanoutSettled);
    instancesErr = fanoutActive && projectsErr && !projectsUsable ? projectsErr : undefined;
  } else if (mode === 'pending' || clusterForbiddenNow) {
    rawInstances = EMPTY_INSTANCES;
    instancesLoaded = false;
    instancesErr = undefined;
  } else {
    rawInstances = singleData ?? EMPTY_INSTANCES;
    instancesLoaded = singleLoaded;
    instancesErr = singleErr;
  }
  const instances = useStableArray(rawInstances);

  const [routeModel] = useK8sModel({ group: 'route.openshift.io', version: 'v1', kind: 'Route' });
  const [enableRoute, setEnableRoute] = React.useState(false);
  const [capabilities, setCapabilities] = React.useState<Capabilities>({ fileUploads: false, openGrafana: false });
  const [routeUrl, setRouteUrl] = React.useState('');

  React.useEffect(() => {
    if (!service || !service.namespace || !service.name) {
      setCapabilities({ fileUploads: false, openGrafana: false });
      setRouteUrl('');
      return;
    }
    let cancelled = false;
    k8sGet({ model: routeModel, name: service.name, ns: service.namespace })
      .catch(() => '')
      .then(
        (route: any) => {
          if (cancelled) return;
          const ingresses = route?.status?.ingress;
          let res = '';
          if (ingresses && ingresses?.length > 0 && ingresses[0]?.host) {
            res = `http://${ingresses[0].host}`;
          }
          setRouteUrl(res);
          setCapabilities({ fileUploads: false, openGrafana: res ? `${res}/grafana` : false });
        },
        () => {
          if (cancelled) return;
          setRouteUrl('');
          setCapabilities({ fileUploads: false, openGrafana: false });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [service, routeModel]);

  const onSelectInstance = React.useCallback((svc: CryostatService) => {
    sessionStorage.setItem(SESSIONSTORAGE_SVC_NS_KEY, svc.namespace);
    sessionStorage.setItem(SESSIONSTORAGE_SVC_NAME_KEY, svc.name);
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: SESSIONSTORAGE_SVC_NS_KEY,
        newValue: svc.namespace,
        storageArea: sessionStorage,
      }),
    );
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: SESSIONSTORAGE_SVC_NAME_KEY,
        newValue: svc.name,
        storageArea: sessionStorage,
      }),
    );
    setService(svc);
  }, []);

  const openCryostatRoute = React.useCallback(() => {
    window.open(routeUrl, '_blank', 'noreferrer');
  }, [routeUrl]);

  React.useLayoutEffect(() => {
    if (!instancesLoaded) {
      return;
    }
    if (instances.length === 0) {
      const { namespace: selectedNs, name: selectedName } = service;
      if ((selectedNs || selectedName) && canConfirmAbsence(selectedNs)) {
        onSelectInstance(NO_INSTANCE);
      }
      setEnableRoute(false);
      return;
    }
    const { namespace: selectedNs, name: selectedName } = service;
    let found = false;
    for (const instance of instances) {
      if (instance?.metadata?.namespace === selectedNs && instance?.metadata?.name === selectedName) {
        found = true;
      }
    }
    if (!found && (selectedNs || selectedName) && canConfirmAbsence(selectedNs)) {
      onSelectInstance(NO_INSTANCE);
    }
    setEnableRoute(found);
  }, [service, instances, onSelectInstance, instancesLoaded, canConfirmAbsence]);

  const noSelection = React.useMemo(
    () => !service || (service.namespace === NO_INSTANCE.namespace && service.name === NO_INSTANCE.name),
    [service],
  );

  const serviceContext = React.useMemo(
    () => buildServices(service),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [service.namespace, service.name],
  );

  const chartContext = React.useMemo(() => buildChartControllers(serviceContext), [serviceContext]);

  React.useEffect(() => {
    if (noSelection) {
      return;
    }
    serviceContext.notificationChannel.connect();
    return () => {
      serviceContext.notificationChannel.destroy();
    };
  }, [noSelection, serviceContext]);

  return React.useMemo(
    () => ({
      service,
      serviceContext,
      chartContext,
      capabilities,
      routeUrl,
      instances,
      instancesLoaded,
      instancesErr,
      skippedNamespaces,
      noSelection,
      enableRoute,
      searchNamespace,
      acquireInstances,
      onSelectInstance,
      openCryostatRoute,
    }),
    [
      service,
      serviceContext,
      chartContext,
      capabilities,
      routeUrl,
      instances,
      instancesLoaded,
      instancesErr,
      skippedNamespaces,
      noSelection,
      enableRoute,
      searchNamespace,
      acquireInstances,
      onSelectInstance,
      openCryostatRoute,
    ],
  );
}

export const CryostatContextProvider = CryostatServiceContext.Provider;

export { ChartContext, ServiceContext };
