import * as vscode from 'vscode';

export function openTextMergeEditor(inputs: { base: string; local: string; remote: string; result: string }) {
  return vscode.commands.executeCommand('_open.mergeEditor', {
    base: vscode.Uri.file(inputs.base).toString(),
    input1: { uri: vscode.Uri.file(inputs.local).toString(), title: '本地修改' },
    input2: { uri: vscode.Uri.file(inputs.remote).toString(), title: '冲突时远端' },
    output: vscode.Uri.file(inputs.result).toString(),
  });
}
