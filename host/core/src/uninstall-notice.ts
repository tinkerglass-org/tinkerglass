export function uninstallNotice(left: number | null): string | null {
  if (!left) return null;
  const count = left === 1 ? "One old version was" : `${left} old versions were`;
  return `${count} still in use on /vendor at uninstall. Restart the goggles, then run tg uninstall again only if tinkerglass is still uninstalled.`;
}
