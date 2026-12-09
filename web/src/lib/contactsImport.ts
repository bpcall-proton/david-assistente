import { registerPlugin } from '@capacitor/core';

const PhoneContacts = registerPlugin<{ getContacts(): Promise<{ contacts: Partial<ImportedContact>[] }> }>('PhoneContacts');

export interface ImportedContact {
  name: string | null;
  phone: string | null;
  email: string | null;
  company: string | null;
}

const unfold = (t: string) => t.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
const vValue = (line: string) => line.slice(line.indexOf(':') + 1).replace(/\\([,;\\])/g, '$1').trim();

/** vCard (.vcf), il formato con cui Android, iPhone e Google esportano la rubrica. */
function parseVcf(text: string): ImportedContact[] {
  return unfold(text)
    .split(/BEGIN:VCARD/i)
    .slice(1)
    .map((card) => {
      const lines = card.split('\n');
      const get = (key: string) => {
        const l = lines.find((x) => new RegExp(`^(item\\d+\\.)?${key}[;:]`, 'i').test(x));
        return l ? vValue(l) : '';
      };
      const n = get('N').split(';');
      const name = get('FN') || [n[1], n[0]].filter(Boolean).join(' ');
      return { name: name || null, phone: get('TEL') || null, email: get('EMAIL') || null, company: get('ORG').split(';')[0] || null };
    });
}

function csvRows(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const sep = (text.split('\n')[0].match(/;/g)?.length ?? 0) > (text.split('\n')[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) row.push(cell), (cell = '');
    else if (ch === '\n') row.push(cell), rows.push(row), (row = []), (cell = '');
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}

/** CSV di Google Contatti, Outlook o un foglio con colonne nome/telefono/email. */
function parseCsv(text: string): ImportedContact[] {
  const [head, ...rows] = csvRows(text.replace(/^\uFEFF/, ''));
  if (!head) return [];
  const h = head.map((x) => x.trim().toLowerCase());
  const col = (...re: RegExp[]) => h.findIndex((x) => re.some((r) => r.test(x)));
  const name = col(/^(name|nome|nome completo|full name|display name)$/);
  const first = col(/^(first name|given name|nome)$/);
  const last = col(/^(last name|family name|cognome)$/);
  const phone = col(/phone.*value/, /^(phone|telefono|cellulare|mobile phone|numero)/, /phone/);
  const email = col(/e-?mail.*value/, /^e-?mail/);
  const company = col(/organization.*name/, /^(company|azienda|organization)/);
  const at = (r: string[], i: number) => (i >= 0 ? r[i]?.trim() || '' : '');
  return rows
    .filter((r) => r.some((c) => c.trim()))
    .map((r) => ({
      name: at(r, name) || [at(r, first), at(r, last)].filter(Boolean).join(' ') || null,
      phone: at(r, phone).split(':::')[0].trim() || null,
      email: at(r, email).split(':::')[0].trim() || null,
      company: at(r, company) || null,
    }));
}

export const parseContactsFile = (fileName: string, text: string) =>
  (/\.vcf$/i.test(fileName) || /BEGIN:VCARD/i.test(text) ? parseVcf(text) : parseCsv(text)).filter((c) => c.name && (c.phone || c.email));

/** Rubrica del telefono (app Android): chiede il permesso ai contatti, null se negato. */
export async function readPhoneContacts(): Promise<ImportedContact[] | null> {
  try {
    const { contacts } = await PhoneContacts.getContacts();
    return contacts
      .map((c) => ({ name: c.name?.trim() || null, phone: c.phone ?? null, email: c.email ?? null, company: c.company ?? null }))
      .filter((c) => c.phone || c.email);
  } catch (e) {
    if ((e as { code?: string }).code === 'DENIED') return null;
    throw e;
  }
}
