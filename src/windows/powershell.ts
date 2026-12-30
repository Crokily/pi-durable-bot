export const psLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** Without -EncodedCommand and -File, which security programs stop: https://github.com/T-Auto/dsh-ops/issues/1253 */
export function powershellArguments(script: string): string[] {
  const sayWhy = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Error.Write(($_.Exception.Message.Trim() -replace '[.\\u3002]$') + ' (' + $_.FullyQualifiedErrorId + ')'); exit 1";
  return ["-NoProfile", "-NonInteractive", "-Command", `try { $ErrorActionPreference = 'Stop'; ${script} } catch { ${sayWhy} }`];
}

export const DECLINED = 3;

export function asAdministrator(script: string): string {
  const args = powershellArguments(script);
  // https://learn.microsoft.com/en-us/cpp/c-language/parsing-c-command-line-arguments
  const line = [...args.slice(0, -1), `"${args.at(-1)!.replace(/(\\*)"/g, '$1$1\\"')}"`].join(" ");
  return `try { $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList ${psLiteral(line)} } catch { exit ${DECLINED} }; exit $p.ExitCode`;
}

export const powershellFile = (file: string, parameters: Readonly<Record<string, string>> = {}): string[] => [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
  `& ${psLiteral(file)}${Object.entries(parameters).map(([name, value]) => ` -${name} ${psLiteral(value)}`).join("")}; exit $LASTEXITCODE`,
];
