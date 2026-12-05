// Everything that originates on-chain or from an RPC endpoint is untrusted:
// strip control / format characters so it cannot forge log lines or drive the terminal.
export function sanitize(value, maxLength = 200) {
  const text = String(value).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

export function errorText(error) {
  return sanitize(error?.shortMessage || error?.message || error, 300);
}

export const consoleLogger = {
  info: (message) => console.log(`${new Date().toISOString()} ${message}`),
  error: (message) => console.error(`${new Date().toISOString()} ERROR ${message}`),
};
