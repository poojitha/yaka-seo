/** Electron wraps rejections from main as "Error invoking remote method 'x': Error: msg"; keep just msg. */
export const ipcMessage = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
