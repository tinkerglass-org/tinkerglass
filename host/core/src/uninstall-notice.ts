export function uninstallNotice(left: number | null): string | null {
  if (!left) return null;
  const count = left === 1 ? "One old version was" : `${left} old versions were`;
  return `${count} still in use. The files on /vendor are inactive. Restart the goggles, then run tg uninstall again to remove them.`;
}
