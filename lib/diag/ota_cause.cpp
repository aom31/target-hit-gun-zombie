#include "ota_cause.h"

namespace tr::diag {

namespace {

// esp_reset_reason_t values (ESP-IDF 5), spelled out so this file needs no ESP-IDF.
OtaCause fromReset(uint8_t reason) {
  switch (reason) {
    case 1: return OtaCause::PowerLoss;   // power on
    case 4:                               // panic
    case 15: return OtaCause::Crash;      // CPU lockup
    case 5:                               // interrupt watchdog
    case 6:                               // task watchdog
    case 7: return OtaCause::Hang;        // other watchdogs
    case 9:                               // brownout
    case 14: return OtaCause::Brownout;   // power glitch
    default: return OtaCause::Restarted;
  }
}

}  // namespace

OtaCause otaCause(const OtaEvidence& e) {
  if (e.newBuild) return OtaCause::None;
  // Came back after installing, still on the old firmware: the bootloader went back.
  if (e.installed) return e.restarted ? OtaCause::RolledBack : OtaCause::NotBack;
  if (e.restarted) return fromReset(e.resetReason);
  switch (e.error) {
    case proto::OtaError::Join:
      return e.apMax != 0 && e.apClients >= e.apMax ? OtaCause::ApFull : OtaCause::JoinFailed;
    case proto::OtaError::Http: return OtaCause::Download;
    case proto::OtaError::Write: return OtaCause::FlashWrite;
    case proto::OtaError::Checksum: return OtaCause::Checksum;
    case proto::OtaError::NoSpace: return OtaCause::NoSpace;
    case proto::OtaError::Busy:
    case proto::OtaError::None: break;
  }
  if (e.timedOut) return OtaCause::TooSlow;
  return e.online ? OtaCause::Stalled : OtaCause::NoReply;
}

const char* toString(OtaCause c) {
  switch (c) {
    case OtaCause::None: return "ok";
    case OtaCause::PowerLoss: return "power_off";
    case OtaCause::Brownout: return "brownout";
    case OtaCause::Crash: return "crash";
    case OtaCause::Hang: return "hang";
    case OtaCause::Restarted: return "restarted";
    case OtaCause::NoReply: return "no_reply";
    case OtaCause::Stalled: return "stalled";
    case OtaCause::JoinFailed: return "join";
    case OtaCause::ApFull: return "ap_full";
    case OtaCause::Download: return "download";
    case OtaCause::FlashWrite: return "flash_write";
    case OtaCause::Checksum: return "checksum";
    case OtaCause::NoSpace: return "no_space";
    case OtaCause::RolledBack: return "rolled_back";
    case OtaCause::NotBack: return "not_back";
    case OtaCause::TooSlow: return "too_slow";
  }
  return "no_reply";
}

const char* describe(OtaCause c) {
  switch (c) {
    case OtaCause::None: return "สำเร็จ";
    case OtaCause::PowerLoss: return "ไฟเข้าหุ่นขาด (ตรวจปลั๊ก สาย และขั้วต่อ)";
    case OtaCause::Brownout: return "ไฟเลี้ยงหุ่นตก (ตรวจอะแดปเตอร์และสาย)";
    case OtaCause::Crash: return "โปรแกรมในหุ่นล้มแล้วรีสตาร์ท";
    case OtaCause::Hang: return "โปรแกรมในหุ่นค้างแล้วรีสตาร์ท";
    case OtaCause::Restarted: return "หุ่นรีสตาร์ทกลางทาง";
    case OtaCause::NoReply: return "หุ่นเงียบไปและยังไม่กลับมา (ไฟดับหรือสัญญาณขาด)";
    case OtaCause::Stalled: return "สัญญาณกับหุ่นขาดช่วง";
    case OtaCause::JoinFailed: return "หุ่นต่อ WiFi ของ hub ไม่ได้ (สัญญาณอ่อน?)";
    case OtaCause::ApFull: return "WiFi ของ hub เต็ม ให้มือถือบางเครื่องออกจาก WiFi ก่อน";
    case OtaCause::Download: return "การส่งไฟล์จาก hub ไปหุ่นขาดกลางทาง";
    case OtaCause::FlashWrite: return "หุ่นเขียนเฟิร์มแวร์ไม่สำเร็จ";
    case OtaCause::Checksum: return "ไฟล์ที่หุ่นได้รับเสียหาย";
    case OtaCause::NoSpace: return "หุ่นไม่มีที่ว่างสำหรับเฟิร์มแวร์ใหม่ (ต้องเสียบสายแฟลช)";
    case OtaCause::RolledBack: return "ติดตั้งแล้วแต่เฟิร์มแวร์ใหม่เริ่มทำงานไม่ผ่าน หุ่นจึงย้อนกลับเวอร์ชันเดิม";
    case OtaCause::NotBack: return "ติดตั้งแล้วแต่หุ่นยังไม่กลับมาออนไลน์";
    case OtaCause::TooSlow: return "ใช้เวลานานเกินไป (สัญญาณช้า)";
  }
  return "ไม่ทราบสาเหตุ";
}

bool canRetry(OtaCause c) {
  // No room will not change on a second try, and one that never came back can't be sent anything.
  return c != OtaCause::None && c != OtaCause::NoSpace && c != OtaCause::NotBack;
}

}  // namespace tr::diag
