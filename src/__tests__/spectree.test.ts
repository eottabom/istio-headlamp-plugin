import { describe, expect, it } from 'vitest';
import { humanizeKey, itemPath, keyPath, keysAreData } from '../components/common/SpecTree';

describe('humanizeKey', () => {
  it('turns Istio schema fields into readable labels', () => {
    expect(humanizeKey('randomSamplingPercentage')).toBe('Random Sampling Percentage');
    expect(humanizeKey('outlierDetection')).toBe('Outlier Detection');
    expect(humanizeKey('host')).toBe('Host');
    expect(humanizeKey('http2MaxRequests')).toBe('Http2 Max Requests');
  });

  // Regression: these keys are data, and rewriting them shows the user a name
  // that does not exist in the cluster.
  it('leaves environment variable names exactly as they are', () => {
    expect(humanizeKey('ISTIO_META_DNS_CAPTURE')).toBe('ISTIO_META_DNS_CAPTURE');
    expect(humanizeKey('GOMAXPROCS')).toBe('GOMAXPROCS');
  });

  it('leaves label and annotation keys alone', () => {
    expect(humanizeKey('app.kubernetes.io/name')).toBe('app.kubernetes.io/name');
    expect(humanizeKey('istio.io/use-waypoint')).toBe('istio.io/use-waypoint');
  });

  it('leaves CEL-style condition keys alone', () => {
    expect(humanizeKey('request.headers[x-admin]')).toBe('request.headers[x-admin]');
    expect(humanizeKey('request.auth.claims[scope]')).toBe('request.auth.claims[scope]');
  });
});

// The path a value sits at, as SpecTree builds it while it walks a spec: a
// number is a list entry, and a key written `=name` is a data key.
const at = (...steps: (string | number)[]) =>
  steps.reduce<readonly string[]>(
    (path, step) =>
      typeof step === 'number'
        ? itemPath(path)
        : step.startsWith('=')
        ? keyPath(path, step.slice(1), true)
        : keyPath(path, step, false),
    []
  );

describe('keysAreData', () => {
  it('reads label, annotation, variable and tag maps as data', () => {
    for (const key of ['labels', 'annotations', 'env', 'customTags', 'tagOverrides']) {
      expect(keysAreData(at(key))).toBe(true);
    }
    expect(keysAreData(at('http', 0, 'match', 0, 'sourceLabels'))).toBe(true);
    expect(keysAreData(at('http', 0, 'match', 0, 'queryParams'))).toBe(true);
    expect(keysAreData(at('http', 0, 'match', 0, 'withoutHeaders'))).toBe(true);
  });

  it('names headers in an HTTP match, and the operations of a route', () => {
    expect(keysAreData(at('http', 0, 'match', 0, 'headers'))).toBe(true);
    // A route's headers hold request and response, which are schema fields.
    expect(keysAreData(at('http', 0, 'headers'))).toBe(false);
    expect(keysAreData(at('http', 0, 'headers', 'request', 'set'))).toBe(true);
    expect(keysAreData(at('http', 0, 'route', 0, 'headers', 'response', 'add'))).toBe(true);
    expect(keysAreData(at('http', 0, 'headers', 'request'))).toBe(false);
    // A set or add anywhere else is a schema field.
    expect(keysAreData(at('set'))).toBe(false);
  });

  it('reads the entries of a list as schema objects, whatever the list is called', () => {
    // WasmPlugin vmConfig.env is a list of {name, value, valueFrom}.
    expect(keysAreData(at('vmConfig', 'env', 0))).toBe(false);
    // ServiceEntry ports is a list; an endpoint's ports maps port names.
    expect(keysAreData(at('ports', 0))).toBe(false);
    expect(keysAreData(at('endpoints', 0, 'ports'))).toBe(true);
    // An EnvoyFilter route match lists its headers.
    expect(keysAreData(at('configPatches', 0, 'patch', 'value', 'match', 'headers', 0))).toBe(
      false
    );
  });

  it('reads the keys below a data key as schema fields again', () => {
    expect(keysAreData(at('tracing', 0, 'customTags', '=my-tag'))).toBe(false);
    // A tag called env is not the env map.
    expect(keysAreData(at('tracing', 0, 'customTags', '=env'))).toBe(false);
    expect(keysAreData(at('http', 0, 'match', 0, 'headers', '=x-env'))).toBe(false);
  });

  it('reads a flat selector as labels and a workload selector as schema', () => {
    expect(keysAreData(at('selector'), { istio: 'ingressgateway' })).toBe(true);
    expect(keysAreData(at('selector'), { matchLabels: { app: 'web' } })).toBe(false);
  });

  it('reads everything below a WasmPlugin pluginConfig as data', () => {
    expect(keysAreData(at())).toBe(false);
    expect(keysAreData(at('pluginConfig'))).toBe(true);
    expect(keysAreData(at('pluginConfig', '=rateLimit'))).toBe(true);
    expect(keysAreData(at('pluginConfig', '=rules', 0))).toBe(true);
  });
});
