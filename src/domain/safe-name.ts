/** A name that is safe as one folder or file name, whoever thought of it. */
export function safeName(input: string, fallback: string): string {
  const name = input
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, 120)
    .trim();
  return name || fallback;
}
