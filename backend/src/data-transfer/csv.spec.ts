import { inflateRawSync } from 'zlib';
import { crc32, exportToCsvZip, unparseCsv } from './csv';
import { exportToGedcom } from './gedcom';

/** Reads a ZIP through its central directory (what unzip tools do). */
function readZip(buf: Buffer): Record<string, string> {
  const eocd = buf.length - 22;
  expect(buf.readUInt32LE(eocd)).toBe(0x06054b50);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(off + 26);
    const data = inflateRawSync(buf.subarray(off + 30 + lnlen, off + 30 + lnlen + csize));
    expect(data.length).toBe(size);
    expect(crc32(data)).toBe(crc);
    out[name] = data.toString('utf8');
    p += 46 + nlen;
  }
  return out;
}

describe('csv export (Papa.unparse-compatible)', () => {
  it('quotes only when needed, empties nulls, CRLF rows, header from first row', () => {
    const csv = unparseCsv([
      { id: 'a', full_name: 'Phạm Văn "Tổ"', note: 'dòng 1\ndòng 2', birth_year: 1900, is_deceased: true, x: null },
      { id: 'b', full_name: 'Lê, Thị', note: ' lead', birth_year: null, is_deceased: false, x: undefined },
    ]);
    expect(csv).toBe(
      'id,full_name,note,birth_year,is_deceased,x\r\n' +
        'a,"Phạm Văn ""Tổ""","dòng 1\ndòng 2",1900,true,\r\n' +
        'b,"Lê, Thị"," lead",,false,',
    );
    expect(unparseCsv([])).toBe('');
  });

  it('zips persons.csv + relationships.csv into a readable archive', () => {
    const zip = exportToCsvZip({
      persons: [{ id: 'p1', full_name: 'Nguyễn Văn A', created_at: new Date('2025-01-01T00:00:00Z') }],
      relationships: [{ type: 'marriage', person_a: 'p1', person_b: 'p2' }],
    });
    expect(readZip(zip)).toEqual({
      'persons.csv': 'id,full_name,created_at\r\np1,Nguyễn Văn A,2025-01-01T00:00:00.000Z',
      'relationships.csv': 'type,person_a,person_b\r\nmarriage,p1,p2',
    });
  });

  it('crc32 matches the standard check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
});

describe('gedcom export (copied from frontend/utils/gedcom.ts)', () => {
  it('renders individuals and families like the frontend', () => {
    const ged = exportToGedcom({
      persons: [
        { id: '1-1', full_name: 'Phạm Văn Tổ', gender: 'male', birth_year: 1900, birth_month: 3, birth_day: 5, is_deceased: true, death_year: 1970 },
        { id: '2-2', full_name: 'Bà', gender: 'female', note: 'a\nb' },
        { id: '3-3', full_name: 'Con', gender: 'other' },
      ],
      relationships: [
        { type: 'marriage', person_a: '1-1', person_b: '2-2' },
        { type: 'biological_child', person_a: '2-2', person_b: '3-3' },
      ],
    });
    expect(ged).toBe(
      [
        '0 HEAD', '1 GEDC', '2 VERS 7.0', '1 SOUR Giapha_OS', '2 NAME Giapha OS', '2 VERS 0.1.0',
        '0 @I11@ INDI', '1 NAME Phạm Văn /Tổ/', '1 SEX M', '1 BIRT', '2 DATE 05 MAR 1900', '1 DEAT Y', '2 DATE 1970',
        '0 @I22@ INDI', '1 NAME Bà //', '1 SEX F', '1 NOTE a', '2 CONT b',
        '0 @I33@ INDI', '1 NAME Con //', '1 SEX U',
        '0 @F1@ FAM', '1 HUSB @I11@', '1 WIFE @I22@', '1 CHIL @I33@',
        '0 TRLR', '',
      ].join('\n'),
    );
  });
});
