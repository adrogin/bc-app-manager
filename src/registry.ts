import * as vscode from 'vscode';

/** Keyed registry used for every extension point (credential providers, backends, resolvers, graph engines, canvases). */
export class Registry<T extends { readonly id: string }> {
  private readonly items = new Map<string, T>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(readonly name: string) {}

  register(item: T): vscode.Disposable {
    if (this.items.has(item.id)) {
      throw new Error(`${this.name} "${item.id}" is already registered.`);
    }
    this.items.set(item.id, item);
    this.emitter.fire();
    return new vscode.Disposable(() => {
      if (this.items.get(item.id) === item) {
        this.items.delete(item.id);
        this.emitter.fire();
      }
    });
  }

  get(id: string): T | undefined {
    return this.items.get(id);
  }

  require(id: string): T {
    const item = this.items.get(id);
    if (!item) {
      throw new Error(`No ${this.name} registered with id "${id}".`);
    }
    return item;
  }

  all(): T[] {
    return [...this.items.values()];
  }
}
