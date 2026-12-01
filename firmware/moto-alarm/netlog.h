// What went wrong with reports over 4G, kept in flash (Preferences "netlog") so that neither a
// restart nor a power cut loses it, and sent with the next report that gets through as "nl" (1.9.1).
// On 2026-11-28 the board did not reach the server for three hours at a spot with a good signal, and
// what it knew about why (the failures, the last request's note) went with the restart that brought
// it back: those live in RTC memory, which only a wake from sleep keeps.
#pragma once
#include <ArduinoJson.h>
#include <time.h>

// At a start that is not a wake from sleep: a report over 4G that began and never ended was cut
// short by a power cut or a restart (`resetReason`: 1 power on, 3 software, 4 crash, 5-7 watchdog,
// 9 brownout).
void netlogBoot(uint8_t resetReason);
// A report over 4G begins. Marked in flash on the battery only: that is where a power cut is the
// question (on the bike's power the key-off restarts are known, and a ride would write every 15 s).
void netlogStart(bool onBattery, time_t now);
// How it ended: ok, or why not ("nonet", "nosim", "stuck", "http 714 1s", ...).
void netlogEnd(bool ok, const char* why, time_t now);
// The modem was on but silent, and was switched off and on again (`answered`: it answered then).
void netlogStuck(bool answered);
// Adds what there is to tell to a report as "nl"; nothing when all went well.
void netlogAdd(JsonDocument& doc);
// A report got through, carrying it: forgotten.
void netlogSent();
