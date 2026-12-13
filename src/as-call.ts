function compiles(code: string): boolean {
  try {
    new Function(`return ${code}`);
    return true;
  } catch {
    return false;
  }
}

/** The code of an eval or a wait js as one call: an expression answers its value, any other code runs as a function body. */
export function asCall(body: string): string {
  const expression = body.trim().replace(/;+\s*$/, '');
  return compiles(`(async () => (${expression}\n))`) ? `(async () => (${expression}\n))()` : `(async () => { ${body}\n})()`;
}
