// CLI JSONL may render the platform shell around a simple verification
// command. Match the whole invocation, never a substring of a script.
export function receiptCommand(command) {
  const raw = String(command || '').trim();
  const posix = raw.match(/^\/(?:usr\/)?bin\/(?:bash|sh|zsh) -l?c (['"])([a-z0-9_.\/-]+(?: [a-z0-9_.\/-]+)*)\1$/i);
  if (posix) return posix[2];
  // Windows exec JSONL doubles path separators. Only canonical shells are eligible,
  // including the redacted PowerShell path shipped with the desktop runtime.
  const ps = raw.match(/^(?:"([^"]+)"|([^"']+?)) (?:-NoProfile )?-Command (['"])([a-z0-9_.\/-]+(?: [a-z0-9_.\/-]+)*)\3$/i);
  if (!ps) return raw;
  const shell = (ps[1] || ps[2]).replaceAll('\\\\', '\\').toLowerCase();
  const known = [
    'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
    'c:\\program files\\powershell\\7\\pwsh.exe',
    'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe',
    '<user_home>\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\native\\powershell\\pwsh.exe',
  ];
  return known.includes(shell) ? ps[4] : raw;
}

// A later failure must supersede any earlier success, even across shells.
export function latestCommandReceipts(receipts) {
  const latest = new Map();
  for (const receipt of receipts) latest.set(receiptCommand(receipt.command), receipt);
  return latest;
}
