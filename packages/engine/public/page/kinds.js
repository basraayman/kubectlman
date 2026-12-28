/** The kinds that this page can do more with than kubectl can with any, whatever name somebody has for them. */

/** `[kind, short, group, view]`: the view is where to look for it first on a map. */
const KINDS = [
  ['Pod', 'po', ''], ['Service', 'svc', ''], ['Endpoints', 'ep', ''], ['ReplicationController', 'rc', ''], ['Namespace', 'ns', ''],
  ['Deployment', 'deploy', 'apps'], ['StatefulSet', 'sts', 'apps'], ['DaemonSet', 'ds', 'apps'], ['ReplicaSet', 'rs', 'apps'],
  ['Job', '', 'batch'], ['CronJob', 'cj', 'batch'], ['Ingress', 'ing', 'networking.k8s.io'], ['HTTPRoute', '', 'gateway.networking.k8s.io'],
  ['ConfigMap', 'cm', '', 'Parts'], ['Secret', '', '', 'Parts'], ['PersistentVolumeClaim', 'pvc', '', 'Parts'], ['ServiceAccount', 'sa', '', 'Parts'],
  ['HorizontalPodAutoscaler', 'hpa', 'autoscaling', 'Parts'], ['PodDisruptionBudget', 'pdb', 'policy', 'Parts'],
  ['NetworkPolicy', 'netpol', 'networking.k8s.io', 'Access'], ['Node', 'no', '', 'Placement'],
];

/** More than one of them. Endpoints are that by themselves. */
export const plural = (word) => (/points$/.test(word) ? word : word.replace(/y$/, 'ie').replace(/s$/, 'se') + 's');

/** Every row of a table asks, and they all have the same few. */
const known = new Map();
/** Which of those this is, in every spelling, so that takes no answer from a cluster. A Service of Knative is none of them. */
export function kindOf(resource) {
  if (!known.has(resource)) {
    const [word, ...rest] = resource.toLowerCase().split('.'), group = rest.join('.').replace(/^v\d\w*(\.|$)/, '');
    const [kind] = KINDS.find(([name, short, its]) => (group === '' || group === its) && [short, name.toLowerCase(), plural(name.toLowerCase())].includes(word)) || [];
    known.set(resource, kind);
  }
  return known.get(resource);
}

export const viewFor = (kind) => (KINDS.find(([name]) => name === kind) || [])[3] || 'Traffic';
