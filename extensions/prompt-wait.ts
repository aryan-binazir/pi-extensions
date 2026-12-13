import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

type WorkingRow = Partial<Pick<ExtensionUIContext, "setWorkingVisible">>;
const shared = Symbol.for("pi-interactive:prompt-waits");
const host = globalThis as { [shared]?: WeakMap<WorkingRow, number> };
const waits = (host[shared] ??= new WeakMap());

export async function whileAwaitingUser<T>(ui: WorkingRow, prompt: () => Promise<T>): Promise<T> {
  const open = waits.get(ui) ?? 0;
  waits.set(ui, open + 1);
  try {
    if (!open) ui.setWorkingVisible?.(false);
    return await prompt();
  } finally {
    const left = waits.get(ui)! - 1;
    if (left) waits.set(ui, left);
    else {
      waits.delete(ui);
      ui.setWorkingVisible?.(true);
    }
  }
}
