#include "netlog.h"

#include <Preferences.h>
#include <string.h>

namespace {

constexpr const char* NS = "netlog";
// Earlier than this the clock has not been set since the board lost its power: it learns the time
// from the server's answers.
constexpr uint32_t CLOCK_SET = 1600000000UL;

struct Log {
  uint32_t open = 0;    // a 4G report began then (1: the clock was not set) and has not ended
  uint16_t n = 0;       // 4G reports that failed since one got through
  uint32_t t1 = 0;      // when the first of them was (0: the clock was not set)
  uint32_t t2 = 0;      // and the last
  char why[28] = "";    // how the last one ended
  uint8_t cut = 0;      // 4G reports cut short by a power cut or a restart
  uint32_t cutAt = 0;   // when the last of those began (0: not known)
  uint8_t cutRst = 0;   // why the board started afresh after it
  uint8_t stuck = 0;    // the modem was on but silent, and was switched off and on
  uint8_t stuckOk = 0;  // ... and answered afterwards
};

uint32_t stamp(time_t now) { return now >= static_cast<time_t>(CLOCK_SET) ? static_cast<uint32_t>(now) : 0; }

template <typename T>
T plusOne(T v, T max) { return v < max ? v + 1 : max; }

// False when nothing has been kept yet.
bool load(Log& l) {
  Preferences p;
  if (!p.begin(NS, true)) return false;
  l.open = p.getUInt("open", 0);
  l.n = p.getUShort("n", 0);
  l.t1 = p.getUInt("t1", 0);
  l.t2 = p.getUInt("t2", 0);
  if (p.isKey("why")) p.getString("why", l.why, sizeof l.why);
  l.cut = p.getUChar("cut", 0);
  l.cutAt = p.getUInt("cutAt", 0);
  l.cutRst = p.getUChar("cutRst", 0);
  l.stuck = p.getUChar("stuck", 0);
  l.stuckOk = p.getUChar("stuckOk", 0);
  p.end();
  return true;
}

}  // namespace

void netlogBoot(uint8_t resetReason) {
  Log l;
  if (!load(l) || !l.open) return;
  Preferences p;
  if (!p.begin(NS, false)) return;
  p.putUChar("cut", plusOne<uint8_t>(l.cut, 255));
  p.putUInt("cutAt", l.open >= CLOCK_SET ? l.open : 0);
  p.putUChar("cutRst", resetReason);
  p.remove("open");
  p.end();
  Serial.printf("netlog: the last report over 4G was cut short (reset %u)\n", static_cast<unsigned>(resetReason));
}

void netlogStart(bool onBattery, time_t now) {
  if (!onBattery) return;
  Preferences p;
  if (!p.begin(NS, false)) return;
  const uint32_t t = stamp(now);
  p.putUInt("open", t ? t : 1);
  p.end();
}

void netlogEnd(bool ok, const char* why, time_t now) {
  Log l;
  load(l);
  if (ok && !l.open) return;  // nothing to write
  Preferences p;
  if (!p.begin(NS, false)) return;
  if (l.open) p.remove("open");
  if (!ok) {
    const uint32_t t = stamp(now);
    if (!l.n) p.putUInt("t1", t);
    p.putUShort("n", plusOne<uint16_t>(l.n, 65535));
    p.putUInt("t2", t);
    char text[sizeof l.why];
    strlcpy(text, why && *why ? why : "?", sizeof text);  // longer would not read back
    p.putString("why", text);
  }
  p.end();
}

void netlogStuck(bool answered) {
  Log l;
  load(l);
  Preferences p;
  if (!p.begin(NS, false)) return;
  p.putUChar("stuck", plusOne<uint8_t>(l.stuck, 255));
  if (answered) p.putUChar("stuckOk", plusOne<uint8_t>(l.stuckOk, 255));
  p.end();
}

void netlogAdd(JsonDocument& doc) {
  Log l;
  if (!load(l) || !(l.n || l.cut || l.stuck)) return;
  JsonObject o = doc["nl"].to<JsonObject>();
  if (l.n) {
    o["n"] = l.n;
    o["why"] = l.why;
    if (l.t1) o["t1"] = l.t1;
    if (l.t2) o["t2"] = l.t2;
  }
  if (l.cut) {
    o["cut"] = l.cut;
    if (l.cutAt) o["cutAt"] = l.cutAt;
    o["cutRst"] = l.cutRst;
  }
  if (l.stuck) {
    o["stuck"] = l.stuck;
    o["stuckOk"] = l.stuckOk;
  }
}

void netlogSent() {
  Log l;
  if (!load(l) || !(l.n || l.cut || l.stuck || l.open)) return;
  Preferences p;
  if (!p.begin(NS, false)) return;
  p.clear();
  p.end();
}
