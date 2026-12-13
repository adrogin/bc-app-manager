import * as vscode from 'vscode';

export type SettingsScope = vscode.ConfigurationTarget.Global | vscode.ConfigurationTarget.Workspace;

/** Opens user or workspace settings.json and returns the editor showing it. */
export async function openSettingsFile(scope: SettingsScope): Promise<vscode.TextEditor | undefined> {
  await vscode.commands.executeCommand(
    scope === vscode.ConfigurationTarget.Global ? 'workbench.action.openSettingsJson' : 'workbench.action.openWorkspaceSettingsFile',
  );
  return vscode.window.activeTextEditor;
}

/** Selects `text` (the first occurrence at or after `after`, if given) and scrolls to it. */
export function revealText(editor: vscode.TextEditor | undefined, text: string, after?: string): boolean {
  if (!editor) {
    return false;
  }
  const doc = editor.document.getText();
  const from = after ? doc.indexOf(after) : 0;
  const at = from < 0 ? -1 : doc.indexOf(text, from);
  if (at < 0) {
    return false;
  }
  const start = editor.document.positionAt(at);
  const range = new vscode.Range(start, editor.document.positionAt(at + text.length));
  editor.selection = new vscode.Selection(range.start, range.end);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  return true;
}
