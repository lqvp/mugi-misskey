/**
 * Build the loader patch that switches an agent run to a different model.
 * The file is passed to `dsh --patch` as a temporary overlay.
 */
export function modelPatchContent(provider: string, model: string, reasoningEffort = ''): string {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    `    provider: ${JSON.stringify(provider)}`,
    `    model: ${JSON.stringify(model)}`,
  ];
  if (reasoningEffort) lines.push(`    reasoningEffort: ${JSON.stringify(reasoningEffort)}`);
  return `${lines.join('\n')}\n`;
}
