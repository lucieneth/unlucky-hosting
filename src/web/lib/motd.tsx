const COLORS: Record<string, string> = {
  0: '#000000', 1: '#0000aa', 2: '#00aa00', 3: '#00aaaa', 4: '#aa0000', 5: '#aa00aa', 6: '#ffaa00', 7: '#aaaaaa',
  8: '#555555', 9: '#5555ff', a: '#55ff55', b: '#55ffff', c: '#ff5555', d: '#ff55ff', e: '#ffff55', f: '#ffffff',
};
export const MOTD_COLORS = Object.entries(COLORS);

interface Style {
  color: string;
  bold: boolean;
  italic: boolean;
  underlined: boolean;
  struck: boolean;
}
const PLAIN: Style = { color: '#aaaaaa', bold: false, italic: false, underlined: false, struck: false };

/** Minecraft writes colors as § and a letter. A color also ends bold, italic and the rest. */
export function parseMotd(text: string): { text: string; style: Style }[] {
  const parts: { text: string; style: Style }[] = [];
  let style = PLAIN;
  for (const [index, piece] of text.split('§').entries()) {
    let rest = piece;
    if (index > 0) {
      const code = piece[0]?.toLowerCase() ?? '';
      rest = piece.slice(1);
      if (COLORS[code]) style = { ...PLAIN, color: COLORS[code] };
      else if (code === 'l') style = { ...style, bold: true };
      else if (code === 'o') style = { ...style, italic: true };
      else if (code === 'n') style = { ...style, underlined: true };
      else if (code === 'm') style = { ...style, struck: true };
      else if (code === 'r') style = PLAIN;
    }
    if (rest) parts.push({ text: rest, style });
  }
  return parts;
}

export function Motd({ text }: { text: string }) {
  return (
    <span className="font-title whitespace-pre-wrap break-words">
      {parseMotd(text).map((part, index) => (
        <span
          key={index}
          style={{
            color: part.style.color,
            fontWeight: part.style.bold ? 700 : undefined,
            fontStyle: part.style.italic ? 'italic' : undefined,
            textDecoration: [part.style.underlined && 'underline', part.style.struck && 'line-through'].filter(Boolean).join(' ') || undefined,
          }}
        >
          {part.text}
        </span>
      ))}
    </span>
  );
}
