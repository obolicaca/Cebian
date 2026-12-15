import { useEffect, useState } from 'react';
import { t } from '@/lib/i18n';
import { inspectLibraryTarget, type LibraryTarget, type LibraryUploadInput } from '@/lib/library/files';
import { isSafeRelPath } from '@/lib/persistence/vfs';
import type { AttachmentFolder } from '@/lib/ui/attachment-preview';

interface LibraryAttachment {
  source: File | AttachmentFolder;
  description: string;
  signal: AbortSignal;
}

function attachmentInput(source: LibraryAttachment['source'], name: string): LibraryUploadInput {
  if (source instanceof File) return { files: [new File([source], name, { type: source.type })] };
  return { name, files: source.files.map(({ path, blob }) => ({ path, file: blob })) };
}

function extension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function useAttachmentTarget(attachment: LibraryAttachment | undefined, destination: string) {
  const source = attachment?.source;
  const folder = source !== undefined && !(source instanceof File);
  const [name, setName] = useState(source?.name ?? '');
  const [useSuggestion, setUseSuggestion] = useState(true);
  const [revision, setRevision] = useState(0);
  const [inspection, setInspection] = useState<{ key: string; target?: LibraryTarget }>();
  const [confirmed, setConfirmed] = useState<LibraryTarget>();
  const key = JSON.stringify([destination, name, revision]);
  const valid = name.trim() === name && isSafeRelPath(name) && !name.includes('/');
  const formatMatches = !source || folder || extension(name) === extension(source.name);
  const error = !valid ? t('vfs.library.invalidName') : !formatMatches ? t('vfs.library.keepExtension') : undefined;

  useEffect(() => {
    if (!source || error) return;
    let active = true;
    const timer = setTimeout(() => {
      void inspectLibraryTarget(destination, name, folder).then(target => {
        if (active) setInspection({ key, target });
      }).catch(() => { if (active) setInspection({ key }); });
    }, 120);
    return () => { active = false; clearTimeout(timer); };
  }, [destination, name, folder, source, key, error]);

  const current = inspection?.key === key ? inspection : undefined;
  const target = current?.target;
  const overwrite = !!target && target === confirmed;
  const conflict = !!target && target.suggestion !== name;
  const needsDecision = conflict && !overwrite && !useSuggestion;
  return {
    target, folder, conflict, overwrite, needsDecision,
    displayName: target && useSuggestion && !overwrite ? target.suggestion : name,
    error: error ?? (current && !target ? t('vfs.library.actionFailed') : undefined),
    rename(value: string) {
      setConfirmed(undefined);
      setUseSuggestion(false);
      setName(value);
      setRevision(value => value + 1);
    },
    acceptSuggestion() { setUseSuggestion(true); },
    cancelOverwrite() { setConfirmed(undefined); },
    confirmOverwrite() { setConfirmed(target); },
    refresh() {
      setConfirmed(undefined);
      setRevision(value => value + 1);
    },
  };
}

export { attachmentInput, useAttachmentTarget, type LibraryAttachment };
