import Database from 'better-sqlite3';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString());
const file = process.env.DATABASE_URL.replace(/^file:/, '');

const db = new Database(file, { timeout: 5000 });
try {
  db.pragma('busy_timeout = 5000');
  const insert = db.prepare('INSERT INTO probe (id, pid, n) VALUES (?, ?, ?)');
  const write = db.transaction((count) => {
    for (let i = 0; i < count; i++) insert.run(`${process.pid}-${i}`, process.pid, i);
  });
  write(input.rows);
} finally {
  db.close();
}

process.stdout.write(JSON.stringify({ pid: process.pid, inserted: input.rows }));
