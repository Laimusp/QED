/** Build the wire representation from synthetic components, including intentionally malformed credentials. */
export function sampleLoginUrl(url: string, login: string, password: string): string {
  const at = url.indexOf('://');
  if (at < 0) throw new Error('В примере адреса нет протокола');
  return url.slice(0, at + 3) + login + ':' + password + '@' + url.slice(at + 3);
}
