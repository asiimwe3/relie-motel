/* Relie Motel booking engine
 * Dependency-free. Runs in the browser, inside a POS WebView, or under Node for tests.
 * No payment code anywhere: this engine only records and confirms reservations.
 *
 * Storage: pass any object with getItem/setItem/removeItem. Defaults to localStorage,
 * falls back to memory when there is none (Node, locked-down WebViews).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RelieBooking = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var KEY = 'relie.bookings.v1';
  var SETTINGS = 'relie.engine.v1';

  /* Room inventory. Edit counts and rates here, or from the desk screen. */
  var DEFAULT_ROOMS = [
    { code: 'SD', name: 'Standard Double', rate: 70000, count: 12 },
    { code: 'ST', name: 'Standard Twin', rate: 150000, count: 10 },
    { code: 'DD', name: 'Deluxe Double', rate: 200000, count: 4 }
  ];

  function memoryStore() {
    var m = {};
    return {
      getItem: function (k) { return k in m ? m[k] : null; },
      setItem: function (k, v) { m[k] = String(v); },
      removeItem: function (k) { delete m[k]; }
    };
  }

  function pickStore(store) {
    if (store) return store;
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        localStorage.setItem('__t', '1'); localStorage.removeItem('__t');
        return localStorage;
      }
    } catch (e) { /* private mode or no DOM storage */ }
    return memoryStore();
  }

  /* ---------- dates: everything is a plain YYYY-MM-DD day number ---------- */
  function toDay(d) {
    if (d instanceof Date) return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || ''));
    if (!m) return null;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  }
  function dayStr(d) {
    var x = toDay(d);
    return x ? x.toISOString().slice(0, 10) : null;
  }
  function today() {
    var n = new Date();
    return dayStr(new Date(n.getFullYear(), n.getMonth(), n.getDate()));
  }
  function nights(from, to) {
    var a = toDay(from), b = toDay(to);
    if (!a || !b) return 0;
    return Math.round((b - a) / 86400000);
  }
  function addDays(d, n) {
    var x = toDay(d);
    return dayStr(new Date(x.getTime() + n * 86400000));
  }
  /* A stay from check-in to check-out occupies the nights in between. */
  function overlaps(booking, from, to) {
    if (booking.status === 'cancelled') return false;
    return booking.checkIn < to && booking.checkOut > from;
  }

  function Engine(opts) {
    opts = opts || {};
    var store = pickStore(opts.store);
    var rooms = opts.rooms || DEFAULT_ROOMS.slice();
    var endpoint = opts.endpoint || 'https://derick-ai-775511bf.base44.app/functions/rmBooking';
    var sync = opts.sync !== false;

    function read(key, fallback) {
      try {
        var raw = store.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) { return fallback; }
    }
    function write(key, value) {
      try { store.setItem(key, JSON.stringify(value)); return true; }
      catch (e) { return false; }
    }

    var settings = read(SETTINGS, null);
    if (settings && settings.rooms && !opts.rooms) rooms = settings.rooms;

    function bookings() { return read(KEY, []); }
    function save(list) { return write(KEY, list); }

    function roomType(code) {
      for (var i = 0; i < rooms.length; i++) if (rooms[i].code === code || rooms[i].name === code) return rooms[i];
      return null;
    }

    /* How many rooms of this type are still free for the whole stay. */
    function available(code, from, to) {
      var rt = roomType(code);
      if (!rt) return 0;
      var used = 0;
      var list = bookings();
      for (var i = 0; i < list.length; i++) {
        if ((list[i].roomType === rt.code || list[i].roomType === rt.name) && overlaps(list[i], from, to)) used++;
      }
      return Math.max(0, rt.count - used);
    }

    function quote(code, from, to) {
      var rt = roomType(code), n = nights(from, to);
      if (!rt || n < 1) return null;
      return { roomType: rt.code, roomName: rt.name, nights: n, rate: rt.rate, totalUgx: n * rt.rate };
    }

    function newRef(list) {
      var stamp = new Date();
      var base = 'RM-' + String(stamp.getFullYear()).slice(2) +
        String(stamp.getMonth() + 1).padStart(2, '0') + String(stamp.getDate()).padStart(2, '0');
      var taken = {};
      for (var i = 0; i < list.length; i++) taken[list[i].ref] = 1;
      var n = 1, ref;
      do { ref = base + '-' + String(n).padStart(3, '0'); n++; } while (taken[ref]);
      return ref;
    }

    function validate(data) {
      var errors = [];
      if (!data || !String(data.guestName || '').trim()) errors.push('Guest name is required.');
      if (!String(data.guestPhone || '').replace(/[^\d]/g, '')) errors.push('Phone number is required.');
      var n = nights(data.checkIn, data.checkOut);
      if (!toDay(data.checkIn)) errors.push('Check-in date is required.');
      if (!toDay(data.checkOut)) errors.push('Check-out date is required.');
      else if (n < 1) errors.push('Check-out must be after check-in.');
      if (!roomType(data.roomType)) errors.push('Choose a room type.');
      return errors;
    }

    function create(data, options) {
      options = options || {};
      var errors = validate(data);
      if (errors.length) return { ok: false, errors: errors };
      var rt = roomType(data.roomType);
      var n = nights(data.checkIn, data.checkOut);
      var free = available(rt.code, data.checkIn, data.checkOut);
      if (free < 1 && !options.allowOverbook) {
        return { ok: false, errors: ['No ' + rt.name + ' left for those dates.'] };
      }
      var list = bookings();
      var booking = {
        ref: newRef(list),
        guestName: String(data.guestName).trim(),
        guestPhone: String(data.guestPhone).trim(),
        guestEmail: String(data.guestEmail || '').trim(),
        roomType: rt.code,
        roomName: rt.name,
        roomNo: String(data.roomNo || ''),
        checkIn: dayStr(data.checkIn),
        checkOut: dayStr(data.checkOut),
        guests: Number(data.guests) || 2,
        nights: n,
        rate: rt.rate,
        totalUgx: n * rt.rate,
        notes: String(data.notes || '').trim(),
        source: options.source || 'pos',
        status: 'confirmed',
        paid: false,
        amountPaid: Math.max(0, Number(data.amountPaid) || 0),
        paymentMethod: String(data.paymentMethod || ''),
        payments: [],
        createdAt: new Date().toISOString(),
        synced: false
      };
      if (booking.amountPaid > booking.totalUgx) booking.amountPaid = booking.totalUgx;
      if (booking.amountPaid > 0) booking.payments.push({ at: booking.createdAt, amount: booking.amountPaid, method: booking.paymentMethod || 'cash' });
      booking.paymentStatus = booking.amountPaid >= booking.totalUgx ? 'paid' : (booking.amountPaid > 0 ? 'partial' : 'unpaid');
      if (booking.roomNo && !roomFree(booking.roomNo, booking.checkIn, booking.checkOut, list)) {
        return { ok: false, errors: ['Room ' + booking.roomNo + ' is already taken for those dates.'] };
      }
      list.push(booking);
      save(list);
      if (sync && booking.source === 'web' && typeof fetch === 'function') {
        try {
          fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              guestName: booking.guestName, guestPhone: booking.guestPhone,
              roomType: booking.roomName, checkIn: booking.checkIn, checkOut: booking.checkOut,
              guests: booking.guests, nights: booking.nights, totalUgx: booking.totalUgx,
              notes: booking.notes, ref: booking.ref, website: ''
            })
          }).then(function (r) { if (r && r.ok) markSynced(booking.ref); }).catch(function () {});
        } catch (e) { /* offline: the desk still has the booking */ }
      }
      return { ok: true, booking: booking };
    }

    function markSynced(ref) {
      var list = bookings();
      for (var i = 0; i < list.length; i++) if (list[i].ref === ref) { list[i].synced = true; save(list); return true; }
      return false;
    }

    function update(ref, patch) {
      var list = bookings();
      for (var i = 0; i < list.length; i++) {
        if (list[i].ref === ref) {
          for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) list[i][k] = patch[k];
          save(list);
          return list[i];
        }
      }
      return null;
    }

    function cancel(ref) { return update(ref, { status: 'cancelled' }); }
    function checkIn(ref) { return update(ref, { status: 'checkedin', checkedInAt: new Date().toISOString() }); }
    function checkOut(ref) { return update(ref, { status: 'checkedout', checkedOutAt: new Date().toISOString() }); }
    function get(ref) {
      var list = bookings();
      for (var i = 0; i < list.length; i++) if (list[i].ref === ref) return list[i];
      return null;
    }

    function arrivals(day) {
      return bookings().filter(function (b) { return b.checkIn === (day || today()) && b.status !== 'cancelled'; });
    }
    function departures(day) {
      return bookings().filter(function (b) { return b.checkOut === (day || today()) && b.status !== 'cancelled'; });
    }
    function inHouse(day) {
      var d = day || today();
      return bookings().filter(function (b) {
        return b.status !== 'cancelled' && b.checkIn <= d && b.checkOut > d;
      });
    }
    function occupiedRooms(day) {
      var d = day || today();
      var total = 0;
      var list = inHouse(d);
      for (var i = 0; i < list.length; i++) total++;
      return total;
    }
    function capacity() {
      var t = 0;
      for (var i = 0; i < rooms.length; i++) t += rooms[i].count;
      return t;
    }
    function occupancy(day) {
      var cap = capacity();
      return cap ? Math.round((occupiedRooms(day) / cap) * 100) : 0;
    }
    function revenue(from, to) {
      var a = from || today(), b = to || addDays(a, 7);
      var sum = 0;
      bookings().forEach(function (bk) {
        if (bk.status === 'cancelled') return;
        if (bk.checkIn >= a && bk.checkIn < b) sum += bk.totalUgx;
      });
      return sum;
    }
    /* 14-day board: how many of each room type are sold per night. */
    function board(from, days) {
      var start = from || today();
      var out = [];
      for (var d = 0; d < (days || 14); d++) {
        var day = addDays(start, d);
        var row = { date: day, rooms: {}, sold: 0, capacity: capacity() };
        for (var i = 0; i < rooms.length; i++) {
          var rt = rooms[i];
          var sold = 0;
          bookings().forEach(function (bk) {
            if (bk.status === 'cancelled') return;
            if ((bk.roomType === rt.code || bk.roomType === rt.name) && bk.checkIn <= day && bk.checkOut > day) sold++;
          });
          row.rooms[rt.code] = { sold: sold, free: Math.max(0, rt.count - sold), count: rt.count };
          row.sold += sold;
        }
        out.push(row);
      }
      return out;
    }

    function search(q) {
      q = String(q || '').toLowerCase().trim();
      if (!q) return bookings().slice().reverse();
      return bookings().filter(function (b) {
        return (b.ref + ' ' + b.guestName + ' ' + b.guestPhone).toLowerCase().indexOf(q) >= 0;
      }).reverse();
    }

    function exportJson() { return JSON.stringify(bookings(), null, 2); }
    function importJson(text) {
      var list = JSON.parse(text);
      if (!Array.isArray(list)) throw new Error('Expected a list of bookings.');
      save(list);
      return list.length;
    }
    function exportCsv() {
      var head = ['ref', 'guestName', 'guestPhone', 'roomType', 'roomName', 'roomNo', 'checkIn', 'checkOut', 'nights', 'guests', 'totalUgx', 'status', 'source', 'createdAt'];
      var rows = [head.join(',')];
      bookings().forEach(function (b) {
        rows.push(head.map(function (k) {
          var v = b[k] == null ? '' : String(b[k]);
          return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
        }).join(','));
      });
      return rows.join('\n');
    }
    function setRooms(list) {
      rooms = list;
      write(SETTINGS, { rooms: rooms });
    }

    /* ---------- rooms, payments and reporting ---------- */

    function roomNumbers(rt) {
      if (rt.numbers && rt.numbers.length) return rt.numbers.slice();
      var out = [], base = ({SD: 100, ST: 200, DD: 300})[rt.code] || 100;
      for (var i = 1; i <= rt.count; i++) out.push(String(base + i));
      return out;
    }

    function allRooms() {
      var out = [];
      for (var i = 0; i < rooms.length; i++) {
        var nums = roomNumbers(rooms[i]);
        for (var j = 0; j < nums.length; j++) {
          out.push({ no: nums[j], code: rooms[i].code, name: rooms[i].name, rate: rooms[i].rate });
        }
      }
      return out;
    }

    function roomFree(no, from, to, list) {
      list = list || bookings();
      for (var i = 0; i < list.length; i++) {
        var b = list[i];
        if (b.status === 'cancelled') continue;
        if (String(b.roomNo) !== String(no)) continue;
        if (overlaps(b, from, to)) return false;
      }
      return true;
    }

    function roomPlan(from, to) {
      var list = bookings(), out = [];
      for (var i = 0; i < rooms.length; i++) {
        var rt = rooms[i], nums = roomNumbers(rt);
        for (var j = 0; j < nums.length; j++) {
          out.push({ no: nums[j], code: rt.code, name: rt.name, rate: rt.rate, free: roomFree(nums[j], from, to, list) });
        }
      }
      return out;
    }

    function paidOf(b) {
      if (typeof b.amountPaid === 'number') return b.amountPaid;
      var sum = 0;
      if (b.payments) for (var i = 0; i < b.payments.length; i++) sum += Number(b.payments[i].amount) || 0;
      return sum;
    }
    function balanceOf(b) { return Math.max(0, (Number(b.totalUgx) || 0) - paidOf(b)); }
    function paymentStatusOf(b) {
      var paid = paidOf(b);
      if (paid >= (Number(b.totalUgx) || 0)) return 'paid';
      return paid > 0 ? 'partial' : 'unpaid';
    }

    function recordPayment(ref, amount, method, note) {
      var list = bookings(), b = null, i;
      for (i = 0; i < list.length; i++) if (list[i].ref === ref) b = list[i];
      if (!b) return { ok: false, errors: ['Booking not found.'] };
      amount = Number(amount);
      if (!(amount > 0)) return { ok: false, errors: ['Enter an amount greater than zero.'] };
      if (amount > balanceOf(b)) amount = balanceOf(b);
      if (!b.payments) b.payments = [];
      b.payments.push({ at: new Date().toISOString(), amount: amount, method: method || 'cash', note: String(note || '') });
      var total = 0;
      for (i = 0; i < b.payments.length; i++) total += Number(b.payments[i].amount) || 0;
      b.amountPaid = total;
      b.paymentMethod = method || b.paymentMethod || 'cash';
      b.paymentStatus = paymentStatusOf(b);
      save(list);
      return { ok: true, booking: b };
    }

    function paymentsByMethod(from, to) {
      var out = { cash: 0, momo: 0, bank: 0, other: 0 };
      var list = bookings();
      for (var i = 0; i < list.length; i++) {
        var b = list[i];
        if (!b.payments) continue;
        for (var j = 0; j < b.payments.length; j++) {
          var p = b.payments[j], day = dayStr(new Date(p.at));
          if (from && day < from) continue;
          if (to && day > to) continue;
          var k = (p.method || 'cash').toLowerCase();
          if (!(k in out)) k = 'other';
          out[k] += Number(p.amount) || 0;
        }
      }
      return out;
    }

    function dashboard(day) {
      day = day || today();
      var list = bookings(), active = [], i, arr = 0, dep = 0, occ = 0, rev = 0, made = 0;
      for (i = 0; i < list.length; i++) if (list[i].status !== 'cancelled') active.push(list[i]);
      for (i = 0; i < active.length; i++) {
        var b = active[i];
        if (b.checkIn === day) arr++;
        if (b.checkOut === day) dep++;
        if (b.checkIn <= day && b.checkOut > day) occ++;
        if (dayStr(new Date(b.createdAt)) === day) { made++; rev += Number(b.totalUgx) || 0; }
      }
      var total = capacity();
      return {
        day: day, arrivals: arr, departures: dep, occupied: occ,
        available: Math.max(0, total - occ), capacity: total,
        todaysBookings: made, revenue: rev, collected: paymentsByMethod(day, day)
      };
    }

    function reports(from, to) {
      var list = bookings(), sold = 0, revenue = 0, cancelled = 0, byType = {}, i;
      for (i = 0; i < list.length; i++) {
        var b = list[i];
        if (b.status === 'cancelled') { cancelled++; continue; }
        if (b.checkIn > to || b.checkOut <= from) continue;
        sold += b.nights || nights(b.checkIn, b.checkOut);
        revenue += Number(b.totalUgx) || 0;
        var k = b.roomName || b.roomType;
        byType[k] = (byType[k] || 0) + 1;
      }
      var days = Math.max(1, nights(from, to));
      return {
        from: from, to: to, days: days, roomNights: sold, revenue: revenue,
        cancelled: cancelled, byType: byType,
        occupancy: Math.round((sold / (capacity() * days)) * 100),
        payments: paymentsByMethod(from, to)
      };
    }


    return {
      rooms: function () { return rooms.slice(); },
      setRooms: setRooms,
      bookings: bookings,
      create: create,
      update: update,
      cancel: cancel,
      checkIn: checkIn,
      checkOut: checkOut,
      get: get,
      available: available,
      quote: quote,
      arrivals: arrivals,
      departures: departures,
      inHouse: inHouse,
      occupancy: occupancy,
      occupiedRooms: occupiedRooms,
      capacity: capacity,
      revenue: revenue,
      board: board,
      search: search,
      exportJson: exportJson,
      importJson: importJson,
      exportCsv: exportCsv,
      nights: nights,
      today: today,
      addDays: addDays,
      validate: validate,
      markSynced: markSynced,
      allRooms: allRooms,
      roomPlan: roomPlan,
      roomFree: roomFree,
      paidOf: paidOf,
      balanceOf: balanceOf,
      paymentStatusOf: paymentStatusOf,
      recordPayment: recordPayment,
      paymentsByMethod: paymentsByMethod,
      dashboard: dashboard,
      reports: reports
    };
  }

  return {
    Engine: Engine,
    rooms: DEFAULT_ROOMS,
    utils: { nights: nights, today: today, addDays: addDays, dayStr: dayStr, overlaps: overlaps }
  };
});
