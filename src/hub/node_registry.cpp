#include "node_registry.h"

namespace tr::hub {

void NodeRegistry::onHello(uint8_t nodeId, const proto::HelloMsg& m, uint32_t nowMs) {
  NodeStatus& n = node(nodeId);
  n.fw[0] = m.fwMajor;
  n.fw[1] = m.fwMinor;
  n.fw[2] = m.fwPatch;
  n.build = m.build;
  n.resetReason = m.resetReason;
  n.mismatches.fill(0);
  n.simulated = false;  // a real board replaces the simulated one
  n.helloSeen = true;
  touch(nodeId, nowMs);
}

void NodeRegistry::touch(uint8_t nodeId, uint32_t nowMs) {
  NodeStatus& n = node(nodeId);
  if (n.online && !n.simulated) {
    const uint32_t gap = nowMs - n.lastSeenMs;
    if (gap > n.gapMs && gap < 3600000UL) n.gapMs = gap;
  }
  n.lastSeenMs = nowMs;
  n.online = true;
  n.everSeen = true;
}

uint8_t NodeRegistry::onHeartbeat(uint8_t nodeId, const proto::HeartbeatMsg& m, int8_t rssi, uint32_t nowMs) {
  NodeStatus& n = node(nodeId);
  const bool fresh = !n.online || n.rssiAvg16 == 0;
  touch(nodeId, nowMs);
  if (rssi != 0) {
    n.rssiRaw = rssi;
    // Running average over ~8 heartbeats (4 s): steady numbers, still follows a real move.
    n.rssiAvg16 = fresh ? static_cast<int16_t>(rssi * 16)
                        : static_cast<int16_t>(n.rssiAvg16 + (rssi * 16 - n.rssiAvg16) / 8);
    n.rssi = static_cast<int8_t>((n.rssiAvg16 - 8) / 16);  // rounded (values are negative)
    if (n.rssiMin == 0 || rssi < n.rssiMin) n.rssiMin = rssi;
    if (n.rssiMax == 0 || rssi > n.rssiMax) n.rssiMax = rssi;
  }
  n.uptimeS = m.uptimeS;
  n.flags = m.flags;
  n.hitCount = m.hitCount;
  uint8_t repair = 0;
  for (uint8_t z = 0; z < kZoneCount; ++z) {
    n.baseline[z] = m.baseline[z];
    n.noise[z] = m.noise[z];
    n.threshold[z] = m.threshold[z];
    n.weakCount[z] = m.weakCount[z];
    n.weakPeak[z] = m.weakPeak[z];
    const LedSteady reported = LedSteady::fromPacked(m.ledState[z]);
    if (reported.sameLook(n.desired[z])) {
      n.mismatches[z] = 0;
    } else if (++n.mismatches[z] >= kMismatchesBeforeRepair) {
      n.mismatches[z] = 0;
      repair |= static_cast<uint8_t>(1u << z);
    }
  }
  return repair;
}

void NodeRegistry::setDesired(uint8_t nodeId, uint8_t zoneMask, const LedSteady& steady) {
  NodeStatus& n = node(nodeId);
  for (uint8_t z = 0; z < kZoneCount; ++z) {
    if (zoneMask & (1u << z)) {
      n.desired[z] = steady;
      n.mismatches[z] = 0;
    }
  }
}

uint8_t NodeRegistry::refresh(uint32_t nowMs) {
  const bool rotate = nowMs - windowStartMs_ >= 60000;
  if (rotate) windowStartMs_ = nowMs;
  uint8_t dropped = 0;
  for (uint8_t i = 0; i < kLaneCount; ++i) {
    NodeStatus& n = nodes_[i];
    if (rotate) {
      n.gapPrevMs = n.gapMs;
      n.rssiMinPrev = n.rssiMin;
      n.rssiMaxPrev = n.rssiMax;
      n.gapMs = 0;
      n.rssiMin = n.rssiMax = 0;
    }
    if (n.simulated) continue;
    if (n.online && nowMs - n.lastSeenMs > proto::kLinkTimeoutMs) {
      const uint32_t gap = nowMs - n.lastSeenMs;
      if (gap > n.gapMs) n.gapMs = gap;
      n.online = false;
      ++n.drops;
      n.rssiAvg16 = 0;  // start the average afresh when it comes back
      dropped |= static_cast<uint8_t>(1u << (i + 1));
    }
  }
  return dropped;
}

int8_t NodeRegistry::recentRssiMin(const NodeStatus& n) {
  if (n.rssiMin == 0) return n.rssiMinPrev;
  if (n.rssiMinPrev == 0) return n.rssiMin;
  return n.rssiMin < n.rssiMinPrev ? n.rssiMin : n.rssiMinPrev;
}

int8_t NodeRegistry::recentRssiMax(const NodeStatus& n) {
  // 0 = no reading in that minute; readings are negative, the strongest is the largest.
  if (n.rssiMax == 0) return n.rssiMaxPrev;
  if (n.rssiMaxPrev == 0) return n.rssiMax;
  return n.rssiMax > n.rssiMaxPrev ? n.rssiMax : n.rssiMaxPrev;
}

bool NodeRegistry::allOnline() const {
  for (const NodeStatus& n : nodes_) {
    if (!n.online) return false;
  }
  return true;
}

uint8_t NodeRegistry::simulateMissing(uint32_t nowMs) {
  uint8_t count = 0;
  for (NodeStatus& n : nodes_) {
    if (n.online) continue;
    n.simulated = true;
    n.online = true;
    n.lastSeenMs = nowMs;
    n.rssi = 0;
    ++count;
  }
  return count;
}

uint8_t NodeRegistry::clearSimulated() {
  uint8_t dropped = 0;
  for (uint8_t i = 0; i < kLaneCount; ++i) {
    NodeStatus& n = nodes_[i];
    if (!n.simulated) continue;
    n.simulated = false;
    n.online = false;
    dropped |= static_cast<uint8_t>(1u << (i + 1));
  }
  return dropped;
}

bool NodeRegistry::anySimulated() const {
  for (const NodeStatus& n : nodes_) {
    if (n.simulated) return true;
  }
  return false;
}

}  // namespace tr::hub
