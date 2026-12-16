/**
 * Batch lines that put an absolute path into `name`. cmd.exe decodes a batch file with the console
 * code page, so a path beyond ASCII is read as UTF-8 and the user's code page is put back at once.
 */
export const cmdSetPath = (name: string, value: string): ReadonlyArray<string> => {
  const set = `set "${name}=${value.replaceAll("%", "%%")}"`;
  if (!/[\u0080-\uffff]/.test(value)) return [set];
  return [
    `for /f "tokens=2 delims=:." %%c in ('chcp') do set "liverary_codepage=%%c"`,
    "chcp 65001 >nul",
    set,
    "chcp %liverary_codepage% >nul",
  ];
};
