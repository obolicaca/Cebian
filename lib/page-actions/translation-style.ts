export const themeInk = 'light-dark(#ea580c, #f97316)';

export function validInk(value: unknown) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : '';
}

export function translationStyles(color = '') {
  const ink = color || themeInk;
  const tint = (percent: number) => `color-mix(in srgb, ${ink} ${percent}%, transparent)`;
  return {
    plain: {},
    dash: { textDecoration: 'underline dashed ' + ink, textUnderlineOffset: '.22em' },
    line: { textDecoration: 'underline solid ' + ink, textUnderlineOffset: '.22em' },
    dots: { textDecoration: 'underline dotted ' + ink, textUnderlineOffset: '.22em' },
    fine: { textDecoration: 'underline dashed ' + ink + ' 1px', textUnderlineOffset: '.15em' },
    wave: { textDecoration: 'underline wavy ' + ink + ' 1px', textUnderlineOffset: '.2em' },
    dashedBox: { border: '1px dashed ' + ink, padding: '.4em' },
    solidBox: { border: '1px solid ' + ink, padding: '.4em' },
    divider: { borderTop: '1px dashed ' + ink, paddingTop: '.4em' },
    quote: { borderInlineStart: '3px solid ' + ink, paddingInlineStart: '.7em' },
    highlight: { backgroundColor: tint(35) },
    marker: { background: `linear-gradient(transparent 40%, ${tint(45)} 40%)` },
    glow: { textShadow: '0 0 .55em ' + ink, fontWeight: 'bold' },
    muted: { opacity: '.66' },
    slate: { color: 'color-mix(in srgb, currentColor 70%, ' + ink + ')' },
    paper: { backgroundColor: 'white', color: '#292524', padding: '.75em', boxShadow: '0 .2em .7em ' + tint(18) },
    italic: { fontStyle: 'italic' },
    bold: { fontWeight: 'bold' },
    background: { backgroundColor: tint(15), padding: '.6em', borderRadius: '.3em' },
  } as const;
}
export type TranslationStyle = keyof ReturnType<typeof translationStyles>;
export const styleNames = Object.keys(translationStyles()) as TranslationStyle[];
