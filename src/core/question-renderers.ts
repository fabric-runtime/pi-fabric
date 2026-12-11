import { readFabricQuestionRendererRegistrationV1, type FabricQuestionRendererV1 } from "../protocol.js";

// Policy hooks and renderers use the same safe alphabet as a decision source.
export const ACTION_POLICY_HOOK_NAME_PATTERN = /^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,63}$/;

/**
 * Question renderers registered over pi.events
 * (`pi-fabric:question-renderer:register:v1`). Registration is always
 * accepted; Fabric consults renderers only when `ui.questionRenderers` is true.
 */
export class FabricQuestionRenderers {
  readonly #renderers = new Map<string, { render: FabricQuestionRendererV1; externalSystems?: readonly string[] }>();

  get size(): number {
    return this.#renderers.size;
  }

  /**
   * Register `render` under `name`; the same name replaces an earlier
   * renderer in its original position, so a reloaded extension does not stack
   * copies. The returned function removes only this registration.
   */
  register(
    name: string,
    render: FabricQuestionRendererV1,
    options?: { externalSystems?: readonly string[] },
  ): () => void {
    if (!ACTION_POLICY_HOOK_NAME_PATTERN.test(name)) {
      throw new Error("Question renderer name must match [A-Za-z0-9@][A-Za-z0-9@._/-]{0,63}");
    }
    if (typeof render !== "function") throw new Error("Question renderer must be a function");
    const registration = {
      render,
      ...(options?.externalSystems !== undefined ? { externalSystems: [...options.externalSystems] } : {}),
    };
    this.#renderers.set(name, registration);
    return () => {
      if (this.#renderers.get(name) === registration) this.#renderers.delete(name);
    };
  }

  clear(): void {
    this.#renderers.clear();
  }

  /** A snapshot in registration order. */
  list(): Array<{ name: string; render: FabricQuestionRendererV1; externalSystems?: readonly string[] }> {
    return [...this.#renderers].map(([name, { render, externalSystems }]) => ({
      name,
      render,
      ...(externalSystems !== undefined ? { externalSystems: [...externalSystems] } : {}),
    }));
  }

  /** This registry when `ui.questionRenderers` is true and a renderer is registered; otherwise undefined. */
  active(enabled: boolean | undefined): FabricQuestionRenderers | undefined {
    return enabled === true && this.size > 0 ? this : undefined;
  }
}

/**
 * Handle one `pi-fabric:question-renderer:register:v1` event: register the
 * renderer and answer through the payload's `respond`. Throws on a malformed
 * payload, like other Fabric registration events.
 */
export function registerQuestionRendererFromEvent(renderers: FabricQuestionRenderers, value: unknown): void {
  const registration = readFabricQuestionRendererRegistrationV1(value);
  if (!registration) throw new Error("Invalid Pi Fabric question renderer registration");
  let unregister: () => void;
  try {
    unregister = renderers.register(
      registration.name,
      registration.render,
      registration.externalSystems !== undefined ? { externalSystems: registration.externalSystems } : undefined,
    );
  } catch (error) {
    registration.respond?.({ ok: false, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  registration.respond?.({ ok: true, unregister });
}
