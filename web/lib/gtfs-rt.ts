// A small reader for GTFS-realtime VehiclePositions (protocol buffers), for just the fields the map needs.
// No dependency: the wire format is read directly. Unknown fields are skipped, so newer feeds still read.
//
// FeedMessage { 1 header: FeedHeader { 3 timestamp }; 2 entity: FeedEntity[] }
// FeedEntity { 1 id; 2 is_deleted; 4 vehicle: VehiclePosition }
// VehiclePosition { 1 trip: TripDescriptor { 1 trip_id; 5 route_id }; 2 position: Position { 1 latitude f32;
//   2 longitude f32; 3 bearing f32; 5 speed f32 (m/s) }; 5 timestamp; 8 vehicle: VehicleDescriptor { 1 id; 2 label } }
// Malformed input throws (the caller treats the feed as down); a vehicle with no usable position is left out.

export interface RtVehicle {
  entityId: string;
  /** vehicle.id, else the entity id. */
  vehicleId: string;
  label: string | null;
  routeId: string | null;
  tripId: string | null;
  lat: number;
  lng: number;
  bearing: number | null;
  /** km/h, from the feed's m/s. */
  speedKph: number | null;
  /** When the vehicle's position was measured (POSIX seconds); null when the feed does not say. */
  timestamp: number | null;
}

export interface RtFeed { timestamp: number | null; vehicles: RtVehicle[] }

const utf8 = new TextDecoder();

class Reader {
  pos: number;
  constructor(readonly buf: Uint8Array, start = 0, readonly end = buf.length) {
    this.pos = start;
  }
  more() { return this.pos < this.end; }
  varint(): number {
    // Up to 64 bits; past 2^53 precision is lost, which is fine for times and lengths.
    let result = 0, mul = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new Error("gtfs-rt: truncated varint");
      const b = this.buf[this.pos++];
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    throw new Error("gtfs-rt: varint too long");
  }
  tag(): [field: number, wire: number] {
    const t = this.varint();
    return [Math.floor(t / 8), t % 8];
  }
  private span(): [number, number] {
    const len = this.varint();
    const start = this.pos, end = start + len;
    if (end > this.end) throw new Error("gtfs-rt: truncated field");
    this.pos = end;
    return [start, end];
  }
  string(max = 64): string {
    const [start, end] = this.span();
    return utf8.decode(this.buf.subarray(start, end)).trim().slice(0, max);
  }
  /** The embedded message at this field, as its own reader. */
  sub(): Reader {
    const [start, end] = this.span();
    return new Reader(this.buf, start, end);
  }
  float(): number {
    if (this.pos + 4 > this.end) throw new Error("gtfs-rt: truncated float");
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).getFloat32(0, true);
    this.pos += 4;
    return v;
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.span();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`gtfs-rt: unsupported wire type ${wire}`);
    if (this.pos > this.end) throw new Error("gtfs-rt: truncated");
  }
}

const LEN = 2, VARINT = 0, F32 = 5;

function readVehicle(r: Reader, entityId: string): RtVehicle | null {
  let tripId: string | null = null, routeId: string | null = null, vid: string | null = null, label: string | null = null;
  let lat = NaN, lng = NaN, bearing: number | null = null, speed: number | null = null, timestamp: number | null = null;
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) {
      const t = r.sub();
      while (t.more()) {
        const [g, x] = t.tag();
        if (g === 1 && x === LEN) tripId = t.string() || null;
        else if (g === 5 && x === LEN) routeId = t.string() || null;
        else t.skip(x);
      }
    } else if (f === 2 && w === LEN) {
      const p = r.sub();
      while (p.more()) {
        const [g, x] = p.tag();
        if (g === 1 && x === F32) lat = p.float();
        else if (g === 2 && x === F32) lng = p.float();
        else if (g === 3 && x === F32) bearing = p.float();
        else if (g === 5 && x === F32) speed = p.float();
        else p.skip(x);
      }
    } else if (f === 5 && w === VARINT) timestamp = r.varint();
    else if (f === 8 && w === LEN) {
      const d = r.sub();
      while (d.more()) {
        const [g, x] = d.tag();
        if (g === 1 && x === LEN) vid = d.string() || null;
        else if (g === 2 && x === LEN) label = d.string() || null;
        else d.skip(x);
      }
    } else r.skip(w);
  }
  // 0,0 is a feed's "no fix", not a place a bus can be.
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return {
    entityId,
    vehicleId: vid ?? entityId,
    label,
    routeId,
    tripId,
    lat,
    lng,
    bearing: bearing != null && Number.isFinite(bearing) && bearing >= 0 && bearing <= 360 ? bearing : null,
    speedKph: speed != null && Number.isFinite(speed) && speed >= 0 && speed < 100 ? speed * 3.6 : null,
    timestamp: timestamp && timestamp > 0 ? timestamp : null,
  };
}

/** Every vehicle position in a FeedMessage (other entity kinds are skipped). */
export function readVehiclePositions(buf: Uint8Array): RtFeed {
  const r = new Reader(buf);
  let timestamp: number | null = null;
  const vehicles: RtVehicle[] = [];
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) {
      const h = r.sub();
      while (h.more()) {
        const [g, x] = h.tag();
        if (g === 3 && x === VARINT) timestamp = h.varint() || null;
        else h.skip(x);
      }
    } else if (f === 2 && w === LEN) {
      const e = r.sub();
      let id = "", deleted = false;
      let vehicle: Reader | null = null;
      while (e.more()) {
        const [g, x] = e.tag();
        if (g === 1 && x === LEN) id = e.string();
        else if (g === 2 && x === VARINT) deleted = e.varint() !== 0;
        else if (g === 4 && x === LEN) vehicle = e.sub();
        else e.skip(x);
      }
      // The id comes first on the wire in practice, but not by rule: the vehicle is read once the entity is.
      const v = vehicle && !deleted ? readVehicle(vehicle, id) : null;
      if (v) vehicles.push(v);
    } else r.skip(w);
  }
  return { timestamp, vehicles };
}
