import { useContext, type ReactElement } from 'react';
import type { FileIconStyle } from '@/lib/persistence/storage';
import { FileIconStyleContext } from '@/lib/ui/chat-appearance';

const fileAccent = 'var(--file-accent, #e95a0e)';

function foldedFile(shaded: boolean, accent = false) {
  return (
    <>
      <path fill="currentColor" fillOpacity={shaded ? 0.11 : 0} d="M13 2.8H7Q4.5 2.8 4.5 5.3V18.7Q4.5 21.2 7 21.2H17Q19.5 21.2 19.5 18.7V9.3Z" />
      <path fill="currentColor" fillOpacity={shaded ? 0.28 : 0} d="M13 3V7.5Q13 9.3 15 9.3H19.5" />
      <path d="M8.5 13h7" />
      <path stroke={accent ? fileAccent : 'currentColor'} strokeWidth={accent ? 2.2 : 1.7} d="M8.5 16.5h4" />
    </>
  );
}

function layeredFolder(shaded: boolean) {
  return (
    <>
      <path fill="currentColor" fillOpacity={shaded ? 0.3 : 0} d="M2 12V6Q2 4 4 4H9L12 6.7H20Q22 6.7 22 9V12" />
      <rect x="2" y="9.5" width="20" height="10.5" rx="2.3" fill="currentColor" fillOpacity={shaded ? 0.11 : 0} />
    </>
  );
}

const accentFolder = (
  <>
    <path d="M2.5 17V6Q2.5 4 4.5 4H9L12 7H19Q21 7 21 9V11" />
    <path d="M2.5 17L4 12Q4.5 10.5 6 10.5H21Q23 10.5 22.4 12.5L20.8 18Q20.2 20 18 20H5Q2 20 2.5 17Z" />
    <path stroke={fileAccent} strokeWidth="2.2" d="M7.8 14.2H12" />
  </>
);

type LinkKind = 'file' | 'folder';

const icons: Record<FileIconStyle, Record<LinkKind, ReactElement>> = {
  minimal: {
    file: <path d="M13 3H6Q4.5 3 4.5 5V19Q4.5 21 6.5 21H17.5Q19.5 21 19.5 19V9.5L13 3V8Q13 9.5 14.5 9.5H19.5" />,
    folder: <path d="M2 18V6Q2 4 4 4H9L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18Z" />,
  },
  shaded: { file: foldedFile(true), folder: layeredFolder(true) },
  solid: {
    file: <path fill="currentColor" stroke="none" fillRule="evenodd" d="M12.5 2H7Q4 2 4 5V19Q4 22 7 22H17Q20 22 20 19V9.5H15Q12.5 9.5 12.5 7ZM14 2.3V7Q14 8 15 8H19.7ZM8 13H16V14.5H8ZM8 16.5H13V18H8Z" />,
    folder: <path fill="currentColor" stroke="none" d="M1.5 9V6Q1.5 3.5 4 3.5H9L12 6.2H20Q22.5 6.2 22.5 9ZM1.5 10.5H22.5V18Q22.5 20.5 20 20.5H4Q1.5 20.5 1.5 18Z" />,
  },
  accent: {
    file: (
      <>
        <rect x="4.5" y="3" width="15" height="18" rx="3" />
        <path d="M8.5 12H15.5M8.5 15.5H13" />
        <path stroke={fileAccent} strokeWidth="2.4" d="M8.5 7.8H12" />
      </>
    ),
    folder: accentFolder,
  },
  layered: { file: foldedFile(false), folder: layeredFolder(false) },
  foldedAccent: { file: foldedFile(false, true), folder: accentFolder },
};

export function FileLinkIcon({ kind }: { kind: LinkKind }) {
  const style = useContext(FileIconStyleContext);
  return (
    <svg
      aria-hidden="true" data-copy-ignore className="block size-[1em] shrink-0"
      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round"
    >
      {icons[style][kind]}
    </svg>
  );
}
