import type { SharedDaemonHostedRunner, SharedDaemonRunnerOptions } from "./hosted-runner.js";

/**
 * Factory hook allowing embedding hosts (e.g. applications embedding Pi +
 * pi-fabric) to supply a custom `SharedDaemonHostedRunner` implementation for
 * every `AgentManager` in the process without modifying user configs.
 */
export type SharedDaemonRunnerFactory = (
  options: SharedDaemonRunnerOptions,
) => SharedDaemonHostedRunner;

const FACTORY_SYMBOL = Symbol.for("pi-fabric.shared-daemon-runner-factory.v1");

interface GlobalFactoryHolder {
  [FACTORY_SYMBOL]?: SharedDaemonRunnerFactory;
}

/**
 * Register a process-wide replacement factory for the shared daemon hosted
 * runner. Pass `undefined` to restore the default `createSharedDaemonHostedRunner`.
 * Returns a disposer that restores the previous factory.
 */
export function setSharedDaemonRunnerFactory(
  factory: SharedDaemonRunnerFactory | undefined,
): () => void {
  const holder = globalThis as GlobalFactoryHolder;
  const previous = holder[FACTORY_SYMBOL];
  if (factory === undefined) {
    delete holder[FACTORY_SYMBOL];
  } else {
    holder[FACTORY_SYMBOL] = factory;
  }
  return () => {
    if (previous === undefined) delete holder[FACTORY_SYMBOL];
    else holder[FACTORY_SYMBOL] = previous;
  };
}

/** Read the currently registered shared daemon runner factory, if any. */
export function getSharedDaemonRunnerFactory(): SharedDaemonRunnerFactory | undefined {
  return (globalThis as GlobalFactoryHolder)[FACTORY_SYMBOL];
}
