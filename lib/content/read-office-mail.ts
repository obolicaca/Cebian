function formatMail(subject?: string, from?: string, date?: string, body?: string, attachments?: (string | null | undefined)[]) {
  const headers = [subject && `# ${subject}`, from && `From: ${from}`, date && `Date: ${date}`].filter(Boolean).join('\n');
  const names = attachments?.filter(Boolean).map(name => JSON.stringify(name)).join(', ');
  return [headers, body?.trim(), names && `Attachments: ${names}`].filter(Boolean).join('\n\n');
}

export async function readOfficeMail(bytes: ArrayBuffer, extension: '.eml' | '.msg'): Promise<string> {
  if (extension === '.eml') {
    const preview = new TextDecoder().decode(bytes.slice(0, 64 * 1024));
    if (!/^(?:[\w-]+):/u.test(preview) || !/\r?\n\r?\n/u.test(preview)) throw new Error('Invalid email headers');
    const { default: PostalMime } = await import('postal-mime');
    const mail = await PostalMime.parse(bytes);
    const from = mail.from && ('address' in mail.from ? mail.from.address || mail.from.name : mail.from.name);
    return formatMail(mail.subject, from, mail.date, mail.text || mail.html, mail.attachments.map(a => a.filename));
  }
  const { default: module } = await import('@kenjiuno/msgreader');
  const MsgReader = typeof module === 'function' ? module : (module as { default: typeof module }).default;
  const mail = new MsgReader(bytes).getFileData();
  if (mail.error || mail.dataType !== 'msg') throw new Error('Invalid Outlook message');
  return formatMail(mail.subject, mail.senderEmail || mail.senderName, mail.clientSubmitTime,
    mail.body || mail.bodyHtml, mail.attachments?.map(a => a.fileName || a.fileNameShort));
}
