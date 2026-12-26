/**
 * Logs estructurados (JSON, una línea por evento) sin datos personales: los mails se enmascaran y nunca se loguean
 * secretos, tokens ni bodies completos (EXPRESS-ERROR-001). Vercel guarda stdout/stderr en sus logs.
 */

export function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at < 1) return s ? '***' : '';
  return `${s[0]}***${s.slice(at)}`;
}

function write(level, event, data) {
  const line = JSON.stringify({ level, event, at: new Date().toISOString(), ...data });
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

export const log = {
  info: (event, data = {}) => write('info', event, data),
  warn: (event, data = {}) => write('warn', event, data),
  error: (event, data = {}) => write('error', event, data),
};

/** Resumen seguro de un error para loguear (sin stack de dependencias ni cuerpos de respuesta enteros). */
export function errInfo(err) {
  if (!err) return {};
  return {
    name: err.name,
    message: String(err.message || '').slice(0, 300),
    status: err.status,
    code: err.code,
    paypalIssue: err.paypalIssue,
    debugId: err.debugId,
  };
}
