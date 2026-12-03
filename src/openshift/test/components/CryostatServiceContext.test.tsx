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
import {
  isForbidden,
  NO_INSTANCE,
  SESSIONSTORAGE_SVC_NAME_KEY,
  SESSIONSTORAGE_SVC_NS_KEY,
  useCryostatServiceContextValue,
} from '@console-plugin/components/CryostatServiceContext';
import {
  checkAccess,
  useActiveNamespace,
  useK8sWatchResource,
  useK8sWatchResources,
} from '@openshift-console/dynamic-plugin-sdk';
import { act, renderHook } from '@testing-library/react';

jest.mock('@app/Shared/Services/Api.service', () => ({
  ApiService: jest.fn().mockImplementation(() => ({ testBaseServer: jest.fn() })),
}));
jest.mock('@app/Shared/Services/Login.service', () => ({ LoginService: jest.fn() }));
jest.mock('@app/Shared/Services/NotificationChannel.service', () => ({
  NotificationChannel: jest.fn().mockImplementation(() => ({
    destroy: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(),
  })),
}));
jest.mock('@app/Shared/Services/Report.service', () => ({ ReportService: jest.fn() }));
jest.mock('@app/Shared/Services/HeapDumpReport.service', () => ({ HeapDumpReportService: jest.fn() }));
jest.mock('@app/Shared/Services/Target.service', () => ({ TargetService: jest.fn() }));
jest.mock('@app/Shared/Services/TargetAlias.service', () => ({ TargetAliasService: jest.fn() }));
jest.mock('@app/Shared/Services/Targets.service', () => ({ TargetsService: jest.fn() }));
jest.mock('@app/Shared/Services/Settings.service', () => ({ SettingsService: jest.fn() }));
jest.mock('@app/Shared/Services/Notifications.service', () => ({ NotificationsInstance: {} }));
jest.mock('@app/Dashboard/Charts/jfr/JFRMetricsChartController', () => ({
  JFRMetricsChartController: jest.fn(),
}));
jest.mock('@app/Dashboard/Charts/mbean/MBeanMetricsChartController', () => ({
  MBeanMetricsChartController: jest.fn(),
}));
jest.mock('@console-plugin/services/PluginContext', () => ({
  pluginServices: { plugin: { proxyUrl: jest.fn() } },
}));
jest.mock('@app/Shared/Redux/ReduxStore', () => ({
  store: {
    getState: jest.fn().mockReturnValue({}),
    dispatch: jest.fn(),
    subscribe: jest.fn().mockReturnValue(jest.fn()),
    [Symbol.observable]: jest.fn(),
  },
}));
jest.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  checkAccess: jest.fn(),
  consoleFetch: jest.fn(),
  k8sGet: jest.fn().mockResolvedValue({}),
  useActiveNamespace: jest.fn(),
  useK8sModel: jest.fn().mockReturnValue([{}]),
  useK8sWatchResource: jest.fn(),
  useK8sWatchResources: jest.fn(),
}));

const ALL_NS = '#ALL_NS#';
const GRACE_MS = 5000;
const DEBOUNCE_MS = 500;

type WatchState = [unknown, boolean, unknown];
type NamespaceResult = { data: unknown; loaded: boolean; loadError?: unknown };
type AccessRule = (namespace: string | undefined, verb: string) => boolean | Error;

let activeNs: string;
let access: AccessRule;
let clusterReviewHangs: boolean;
let singleResult: WatchState;
let projectsResult: WatchState;
let nsResults: Record<string, NamespaceResult>;

const svc = (namespace: string, name: string) => ({ metadata: { namespace, name } });
const project = (name: string) => ({ metadata: { name } });
const setProjects = (...names: string[]) => {
  projectsResult = [names.map(project), true, undefined];
};
const setNs = (namespace: string, data: unknown[]) => {
  nsResults[namespace] = { data, loaded: true, loadError: undefined };
};

const settle = (ms = 0) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

const lastCall = (mock: unknown, fromEnd = 1) => {
  const calls = (mock as jest.Mock).mock.calls;
  return calls[calls.length - fromEnd][0];
};
const projectWatch = () => lastCall(useK8sWatchResource, 1);
const serviceWatch = () => lastCall(useK8sWatchResource, 2);
const resourcesMap = () => lastCall(useK8sWatchResources);
const resourceKeys = () => Object.keys(resourcesMap());

const renderContext = () => renderHook(() => useCryostatServiceContextValue());

/**
 * Renders the hook with all projects selected for a user who may not list Services cluster-wide, and
 * optionally registers a consumer so that the per-namespace discovery is running.
 */
const startFanout = async (names: string[], rule?: AccessRule, acquire = true) => {
  setProjects(...names);
  access = rule ?? ((namespace) => namespace !== undefined);
  activeNs = ALL_NS;
  const view = renderContext();
  await settle();
  let release: () => void = () => undefined;
  if (acquire) {
    act(() => {
      release = view.result.current.acquireInstances();
    });
  }
  await settle();
  await settle();
  return { view, release: () => act(() => release()) };
};

beforeEach(() => {
  jest.useFakeTimers();
  sessionStorage.clear();
  activeNs = 'ns-a';
  access = () => true;
  clusterReviewHangs = false;
  singleResult = [[], false, undefined];
  projectsResult = [[], false, undefined];
  nsResults = {};

  (useActiveNamespace as jest.Mock).mockImplementation(() => [activeNs]);
  (checkAccess as jest.Mock).mockImplementation(({ namespace, verb }) => {
    if (namespace === undefined && clusterReviewHangs) {
      return new Promise(() => undefined);
    }
    const rule = access(namespace, verb);
    return rule instanceof Error ? Promise.reject(rule) : Promise.resolve({ status: { allowed: rule } });
  });
  (useK8sWatchResource as jest.Mock).mockImplementation((watch) => {
    if (!watch) {
      return [undefined, false, undefined];
    }
    return watch.groupVersionKind.kind === 'Project' ? projectsResult : singleResult;
  });
  (useK8sWatchResources as jest.Mock).mockImplementation((map: Record<string, unknown>) => {
    const out: Record<string, NamespaceResult> = {};
    Object.keys(map).forEach((ns) => {
      out[ns] = nsResults[ns] ?? { data: [], loaded: false };
    });
    return out;
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('isForbidden', () => {
  it.each([
    [{ code: 403 }, true],
    [{ response: { status: 403 } }, true],
    [{ json: { code: 403 } }, true],
    [{ code: 500 }, false],
    [undefined, false],
    [new Error('x'), false],
  ])('classifies %j as %s', (err, expected) => {
    expect(isForbidden(err)).toBe(expected);
  });
});

describe('useCryostatServiceContextValue — discovery mode selection', () => {
  it('watches only the selected namespace and performs no access review', async () => {
    singleResult = [[svc('ns-a', 'one')], true, undefined];
    const view = renderContext();
    await settle();

    expect(serviceWatch()).toMatchObject({ isList: true, namespace: 'ns-a', groupVersionKind: { kind: 'Service' } });
    expect(projectWatch()).toBeNull();
    expect(checkAccess).not.toHaveBeenCalled();
    expect(view.result.current.instances).toEqual([svc('ns-a', 'one')]);
    expect(view.result.current.instancesLoaded).toBe(true);
  });

  it('waits for the cluster-wide review before watching any Services', async () => {
    activeNs = ALL_NS;
    clusterReviewHangs = true;
    const view = renderContext();
    await settle();

    expect(serviceWatch()).toBeNull();
    expect(projectWatch()).toBeNull();
    expect(view.result.current.instancesLoaded).toBe(false);
  });

  it('uses one cluster-scoped watch when list and watch are both allowed', async () => {
    activeNs = ALL_NS;
    singleResult = [[svc('ns-a', 'one')], true, undefined];
    const view = renderContext();
    await settle();

    expect(serviceWatch()).toMatchObject({ isList: true, groupVersionKind: { kind: 'Service' } });
    expect(serviceWatch().namespace).toBeUndefined();
    expect(projectWatch()).toBeNull();
    const verbs = (checkAccess as jest.Mock).mock.calls.map(([attrs]) => attrs.verb).sort();
    expect(verbs).toEqual(['list', 'watch']);
    (checkAccess as jest.Mock).mock.calls.forEach(([attrs]) => expect(attrs.namespace).toBeUndefined());
    expect(view.result.current.instances).toEqual([svc('ns-a', 'one')]);
  });

  it('falls back to per-namespace discovery when watch is denied although list is allowed', async () => {
    setProjects('a');
    activeNs = ALL_NS;
    access = (namespace, verb) => (namespace === undefined ? verb === 'list' : true);
    const view = renderContext();
    await settle();
    act(() => {
      view.result.current.acquireInstances();
    });
    await settle();

    expect(serviceWatch()).toBeNull();
    expect(projectWatch()).toMatchObject({ groupVersionKind: { kind: 'Project' } });
  });

  it('falls back to per-namespace discovery when cluster-wide list is denied', async () => {
    const { view } = await startFanout(['a']);

    expect(serviceWatch()).toBeNull();
    expect(projectWatch()).toMatchObject({ groupVersionKind: { kind: 'Project' } });
    expect(view.result.current.searchNamespace).toBe(ALL_NS);
  });

  it('fails open to the cluster-scoped watch when the access review itself fails', async () => {
    activeNs = ALL_NS;
    access = () => new Error('review unavailable');
    singleResult = [[svc('ns-a', 'one')], true, undefined];
    const view = renderContext();
    await settle();

    expect(serviceWatch()).toMatchObject({ groupVersionKind: { kind: 'Service' } });
    expect(view.result.current.instances).toEqual([svc('ns-a', 'one')]);
  });

  it('latches to per-namespace discovery when the cluster-scoped watch is rejected with 403', async () => {
    setProjects('a');
    activeNs = ALL_NS;
    singleResult = [undefined, false, { code: 403 }];
    const view = renderContext();
    await settle();

    expect(view.result.current.instancesErr).toBeUndefined();
    expect(view.result.current.instancesLoaded).toBe(false);

    act(() => {
      view.result.current.acquireInstances();
    });
    await settle();

    expect(serviceWatch()).toBeNull();
    expect(projectWatch()).toMatchObject({ groupVersionKind: { kind: 'Project' } });
  });

  it('survives transitions between all modes without changing hook order', async () => {
    setProjects('a');
    singleResult = [[svc('ns-a', 'one')], true, undefined];
    const view = renderContext();
    await settle();

    activeNs = ALL_NS;
    view.rerender();
    await settle();

    singleResult = [undefined, false, { code: 403 }];
    view.rerender();
    await settle();
    act(() => {
      view.result.current.acquireInstances();
    });
    await settle();

    activeNs = 'ns-a';
    singleResult = [[svc('ns-a', 'one')], true, undefined];
    view.rerender();
    await settle();

    expect(view.result.current.searchNamespace).toBe('ns-a');
    expect(view.result.current.instances).toEqual([svc('ns-a', 'one')]);
  });
});

const allowOnly =
  (...allowed: string[]): AccessRule =>
  (namespace) =>
    namespace !== undefined && allowed.indexOf(namespace) >= 0;

describe('useCryostatServiceContextValue — per-namespace fan-out', () => {
  it('watches only namespaces where both list and watch are allowed and reports the rest as skipped', async () => {
    const rule: AccessRule = (namespace, verb) => {
      if (namespace === 'a') return true;
      if (namespace === 'b') return verb === 'list';
      return false;
    };
    const { view } = await startFanout(['a', 'b', 'c'], rule);

    expect(resourceKeys()).toEqual(['a']);
    expect(view.result.current.skippedNamespaces).toEqual(['b', 'c']);
  });

  it('builds the watch map once the access of every namespace is known', async () => {
    await startFanout(['a', 'b', 'c']);

    const sizes = (useK8sWatchResources as jest.Mock).mock.calls.map(([map]) => Object.keys(map).length);
    expect(sizes.every((n) => n === 0 || n === 3)).toBe(true);
    expect(sizes).toContain(3);
  });

  it('drops a namespace from the watch map when its watch is rejected with 403', async () => {
    const { view } = await startFanout(['a', 'b']);
    expect(resourceKeys()).toEqual(['a', 'b']);

    nsResults['a'] = { data: [], loaded: false, loadError: { code: 403 } };
    setNs('b', [svc('b', 'one')]);
    view.rerender();
    await settle();

    expect(resourceKeys()).toEqual(['b']);
    expect(view.result.current.skippedNamespaces).toEqual(['a']);
    expect(view.result.current.instances).toEqual([svc('b', 'one')]);
  });

  it('keeps a namespace with a transient error and reports it as skipped', async () => {
    const { view } = await startFanout(['a', 'b']);

    nsResults['a'] = { data: [], loaded: false, loadError: { code: 500 } };
    setNs('b', [svc('b', 'one')]);
    view.rerender();
    await settle();

    expect(resourceKeys()).toEqual(['a', 'b']);
    expect(view.result.current.skippedNamespaces).toEqual(['a']);
    expect(view.result.current.instancesLoaded).toBe(true);
  });

  it('debounces additions to the Project list', async () => {
    const { view } = await startFanout(['a']);
    expect(resourceKeys()).toEqual(['a']);

    setProjects('a', 'b');
    view.rerender();
    await settle(DEBOUNCE_MS - 100);
    expect(resourceKeys()).toEqual(['a']);

    await settle(100);
    await settle();
    expect(resourceKeys()).toEqual(['a', 'b']);
  });

  it('debounces removals from the Project list', async () => {
    const { view } = await startFanout(['a', 'b']);

    setProjects('a');
    view.rerender();
    await settle(DEBOUNCE_MS - 100);
    expect(resourceKeys()).toEqual(['a', 'b']);

    await settle(100);
    await settle();
    expect(resourceKeys()).toEqual(['a']);
  });

  it('keeps the last known namespaces and does not block the page when the Project watch later fails', async () => {
    const { view } = await startFanout(['a', 'b']);
    setNs('a', [svc('a', 'one')]);
    setNs('b', []);
    view.rerender();
    await settle();

    projectsResult = [[], true, { code: 500 }];
    view.rerender();
    await settle(DEBOUNCE_MS * 2);

    expect(resourceKeys()).toEqual(['a', 'b']);
    expect(view.result.current.instancesErr).toBeUndefined();
    expect(view.result.current.instances).toEqual([svc('a', 'one')]);
    expect(view.result.current.instancesLoaded).toBe(true);
  });

  it('surfaces the Project watch error when it fails before any Project was seen', async () => {
    const err = { code: 500 };
    projectsResult = [[], false, err];
    access = (namespace) => namespace !== undefined;
    activeNs = ALL_NS;
    const view = renderContext();
    await settle();
    act(() => {
      view.result.current.acquireInstances();
    });
    await settle(DEBOUNCE_MS * 2);

    expect(view.result.current.instancesErr).toBe(err);
    expect(view.result.current.instancesLoaded).toBe(false);
  });

  it('retries a namespace that was rejected with 403 in a new discovery session', async () => {
    const { view, release } = await startFanout(['a', 'b']);
    nsResults['a'] = { data: [], loaded: false, loadError: { code: 403 } };
    setNs('b', []);
    view.rerender();
    await settle();
    expect(resourceKeys()).toEqual(['b']);

    release();
    await settle(GRACE_MS);
    expect(resourceKeys()).toEqual([]);

    nsResults['a'] = { data: [], loaded: true };
    act(() => {
      view.result.current.acquireInstances();
    });
    await settle();
    await settle();

    expect(resourceKeys()).toEqual(['a', 'b']);
  });
});

describe('useCryostatServiceContextValue — consumer gate', () => {
  it('does not watch Projects or Services while no consumer holds the instance list', async () => {
    const { view } = await startFanout(['a'], undefined, false);
    await settle(GRACE_MS * 2);

    expect(projectWatch()).toBeNull();
    expect(resourceKeys()).toEqual([]);
    expect(view.result.current.instances).toEqual([]);
    expect(view.result.current.instancesLoaded).toBe(false);
  });

  it('starts the discovery when a consumer acquires the list', async () => {
    const { view } = await startFanout(['a'], undefined, false);
    expect(projectWatch()).toBeNull();

    act(() => {
      view.result.current.acquireInstances();
    });
    await settle();
    await settle();

    expect(projectWatch()).toMatchObject({ groupVersionKind: { kind: 'Project' } });
    expect(resourceKeys()).toEqual(['a']);
  });

  it('stops the discovery only after the grace period once the last consumer releases', async () => {
    const { release } = await startFanout(['a']);
    expect(projectWatch()).not.toBeNull();

    release();
    await settle(GRACE_MS - 1);
    expect(projectWatch()).not.toBeNull();
    expect(resourceKeys()).toEqual(['a']);

    await settle(1);
    expect(projectWatch()).toBeNull();
    expect(resourceKeys()).toEqual([]);
  });

  it('keeps the discovery running when a consumer reacquires within the grace period', async () => {
    const { view, release } = await startFanout(['a']);

    release();
    await settle(GRACE_MS / 2);
    act(() => {
      view.result.current.acquireInstances();
    });
    await settle(GRACE_MS * 2);

    expect(projectWatch()).not.toBeNull();
    expect(resourceKeys()).toEqual(['a']);
  });

  it('stays active until every consumer has released', async () => {
    const { view, release } = await startFanout(['a']);
    act(() => {
      view.result.current.acquireInstances();
    });

    release();
    await settle(GRACE_MS * 2);

    expect(projectWatch()).not.toBeNull();
  });

  it('ignores a repeated release of the same acquisition', async () => {
    const { view, release } = await startFanout(['a']);
    let second: () => void = () => undefined;
    act(() => {
      second = view.result.current.acquireInstances();
    });

    release();
    release();
    await settle(GRACE_MS * 2);
    expect(projectWatch()).not.toBeNull();

    act(() => second());
    await settle(GRACE_MS);
    expect(projectWatch()).toBeNull();
  });

  it('does not gate the single-namespace watch', async () => {
    singleResult = [[svc('ns-a', 'one')], true, undefined];
    const view = renderContext();
    await settle(GRACE_MS * 2);

    expect(serviceWatch()).toMatchObject({ namespace: 'ns-a' });
    expect(view.result.current.instances).toEqual([svc('ns-a', 'one')]);
  });

  it('does not gate the cluster-scoped watch', async () => {
    activeNs = ALL_NS;
    singleResult = [[svc('ns-a', 'one')], true, undefined];
    const view = renderContext();
    await settle(GRACE_MS * 2);

    expect(serviceWatch()).toMatchObject({ groupVersionKind: { kind: 'Service' } });
    expect(view.result.current.instances).toEqual([svc('ns-a', 'one')]);
  });
});

describe('useCryostatServiceContextValue — aggregation', () => {
  it('merges the namespaces into one list ordered by namespace and name', async () => {
    const { view } = await startFanout(['a', 'b']);
    setNs('b', [svc('b', 'x')]);
    setNs('a', [svc('a', 'z'), svc('a', 'm')]);
    view.rerender();
    await settle();

    expect(view.result.current.instances).toEqual([svc('a', 'm'), svc('a', 'z'), svc('b', 'x')]);
    expect(view.result.current.instancesLoaded).toBe(true);
  });

  it('is not loaded until every watched namespace has loaded', async () => {
    const { view } = await startFanout(['a', 'b']);
    setNs('a', [svc('a', 'one')]);
    view.rerender();
    await settle();
    expect(view.result.current.instancesLoaded).toBe(false);

    setNs('b', []);
    view.rerender();
    await settle();
    expect(view.result.current.instancesLoaded).toBe(true);
  });

  it('stays loaded while the watch map is rebuilt for a new Project', async () => {
    const { view } = await startFanout(['a']);
    setNs('a', [svc('a', 'one')]);
    view.rerender();
    await settle();
    expect(view.result.current.instancesLoaded).toBe(true);

    setProjects('a', 'b');
    view.rerender();
    await settle(DEBOUNCE_MS);
    await settle();

    expect(resourceKeys()).toEqual(['a', 'b']);
    expect(view.result.current.instancesLoaded).toBe(true);
    expect(view.result.current.instances).toEqual([svc('a', 'one')]);
  });

  it('reports loaded with an empty list when the user can see no Projects', async () => {
    const { view } = await startFanout([]);

    expect(resourceKeys()).toEqual([]);
    expect(view.result.current.instances).toEqual([]);
    expect(view.result.current.instancesLoaded).toBe(true);
  });

  it('reports loaded with an empty list when no visible Project allows listing Services', async () => {
    const { view } = await startFanout(['a', 'b'], allowOnly());

    expect(resourceKeys()).toEqual([]);
    expect(view.result.current.skippedNamespaces).toEqual(['a', 'b']);
    expect(view.result.current.instancesLoaded).toBe(true);
  });

  it('keeps the instances array identity while the contents are unchanged', async () => {
    const { view } = await startFanout(['a']);
    setNs('a', [svc('a', 'one')]);
    view.rerender();
    await settle();
    const first = view.result.current.instances;

    nsResults['a'] = { data: [svc('a', 'one')], loaded: true };
    view.rerender();
    await settle();

    expect(view.result.current.instances).toEqual(first);
    expect(view.result.current.skippedNamespaces).toEqual([]);
  });
});

describe('useCryostatServiceContextValue — selection reset', () => {
  const select = (namespace: string, name: string) => {
    sessionStorage.setItem(SESSIONSTORAGE_SVC_NS_KEY, namespace);
    sessionStorage.setItem(SESSIONSTORAGE_SVC_NAME_KEY, name);
  };

  it('clears the selection when its namespace was listed and the instance is absent', async () => {
    select('a', 'gone');
    const { view } = await startFanout(['a', 'b']);
    setNs('a', [svc('a', 'other')]);
    setNs('b', []);
    view.rerender();
    await settle();

    expect(view.result.current.service).toEqual(NO_INSTANCE);
  });

  it('clears the selection when its namespace is no longer among the visible Projects', async () => {
    select('deleted', 'cryostat');
    const { view } = await startFanout(['a']);
    setNs('a', [svc('a', 'one')]);
    view.rerender();
    await settle();

    expect(view.result.current.service).toEqual(NO_INSTANCE);
  });

  it('keeps the selection when its namespace was skipped for lack of permission', async () => {
    select('b', 'cryostat');
    const { view } = await startFanout(['a', 'b'], allowOnly('a'));
    setNs('a', []);
    view.rerender();
    await settle();

    expect(view.result.current.instancesLoaded).toBe(true);
    expect(view.result.current.service).toEqual({ namespace: 'b', name: 'cryostat' });
  });

  it('keeps the selection when its namespace is failing', async () => {
    select('a', 'cryostat');
    const { view } = await startFanout(['a', 'b']);
    nsResults['a'] = { data: [], loaded: false, loadError: { code: 500 } };
    setNs('b', [svc('b', 'one')]);
    view.rerender();
    await settle();

    expect(view.result.current.service).toEqual({ namespace: 'a', name: 'cryostat' });
  });

  it('keeps a selection that is present in the aggregated list', async () => {
    select('b', 'cryostat');
    const { view } = await startFanout(['a', 'b']);
    setNs('a', []);
    setNs('b', [svc('b', 'cryostat')]);
    view.rerender();
    await settle();

    expect(view.result.current.service).toEqual({ namespace: 'b', name: 'cryostat' });
    expect(view.result.current.enableRoute).toBe(true);
  });

  it('clears an absent selection outside the fan-out as before', async () => {
    select('ns-a', 'gone');
    singleResult = [[svc('ns-a', 'other')], true, undefined];
    const view = renderContext();
    await settle();

    expect(view.result.current.service).toEqual(NO_INSTANCE);
  });

  it('keeps the selection in a Project that the debounced discovery has not yet picked up', async () => {
    select('new', 'cryostat');
    const { view } = await startFanout(['a']);
    setNs('a', [svc('a', 'one')]);
    setProjects('a', 'new');
    view.rerender();
    await settle(DEBOUNCE_MS - 100);

    expect(view.result.current.service).toEqual({ namespace: 'new', name: 'cryostat' });
  });

  it('clears an absent selection in cluster-wide mode', async () => {
    select('ns-a', 'gone');
    activeNs = ALL_NS;
    singleResult = [[svc('ns-b', 'other')], true, undefined];
    const view = renderContext();
    await settle();

    expect(view.result.current.service).toEqual(NO_INSTANCE);
  });
});
