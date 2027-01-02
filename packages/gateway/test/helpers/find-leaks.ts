const SNIPPET_RADIUS = 40;

/**
 * The base64 characters that `bytes` turn into wherever they sit inside a longer value.
 * Each of the three alignments gives different ones. The characters at either end also
 * depend on the neighbouring bytes, so they are left out.
 */
function base64Forms(bytes: Buffer): string[] {
  return [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString(
      "base64",
    );
    const start = Math.ceil((offset * 8) / 6);
    const end = Math.floor(((offset + bytes.length) * 8) / 6);
    return encoded.slice(start, end);
  });
}

/**
 * Where `secret` turns up in `text`: as it is, or in base64, base64url or hex, also inside
 * a longer encoded value. Returns the surroundings of the first hit of each kind. A text
 * secret should be plain letters and digits, which JSON, URLs and SQL leave alone.
 */
export function findLeaks(text: string, secret: string | Uint8Array): string[] {
  const bytes = Buffer.from(secret as Uint8Array);
  const exact = base64Forms(bytes).flatMap((form) => [
    form,
    form.replaceAll("+", "-").replaceAll("/", "_"),
  ]);
  const ignoringCase = [bytes.toString("hex")];
  if (typeof secret === "string") ignoringCase.push(secret.toLowerCase());

  const lowered = text.toLowerCase();
  const hits = [
    ...new Set(exact).values().map((form) => text.indexOf(form)),
    ...ignoringCase.map((form) => lowered.indexOf(form)),
  ];
  return hits
    .filter((at) => at !== -1)
    .map((at) =>
      text.slice(Math.max(0, at - SNIPPET_RADIUS), at + SNIPPET_RADIUS),
    );
}
