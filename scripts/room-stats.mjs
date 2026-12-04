import { DatabaseSync } from 'node:sqlite';

try {
  const db = new DatabaseSync(process.env.SANTA_DATABASE || './data/santa.sqlite', { readOnly: true });
  try {
    const { total, stored } = db.prepare(`
      SELECT (SELECT COUNT(*) FROM room_registry) AS total, (SELECT COUNT(*) FROM rooms) AS stored
    `).get();
    console.log(`Всего учтённых комнат: ${total}\nСейчас в базе: ${stored}`);
  } finally {
    db.close();
  }
} catch (error) {
  console.error('Статистика недоступна. Проверьте путь к базе и запустите сервер для обновления её схемы.');
  process.exitCode = 1;
}
