// Child process for race.test.js: tries to book the same slot many times on a shared DB file.
const { createReservation } = await import('../server/booking.js');
const { customers } = await import('../server/repo.js');
const { addDays, isoDate, clock } = await import('../server/time.js');
const date = addDays(isoDate(clock.now()), 3);
let ok = 0, unavailable = 0;
if (process.argv[2] !== 'init') {
  for (let i = 0; i < 15; i++) {
    try {
      const c = customers.create({ name: 'P' + process.pid, email: `${process.pid}-${i}@race.test` });
      createReservation({ customer_id: c.id, party_size: 2, date, time: '19:00', source: 'race' });
      ok++;
    } catch (e) { if (e.code === 'unavailable') unavailable++; else throw e; }
  }
}
console.log(JSON.stringify({ ok, unavailable }));
