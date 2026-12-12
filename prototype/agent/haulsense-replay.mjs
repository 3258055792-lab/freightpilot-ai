// FreightPilot 自编合成航程，仅借用 HaulSense Tracking 的字段结构，非沙盒实测回执。
const port = (name, unlocode, timezone) => ({
  name, unlocode, timezone, city: name, country: unlocode.slice(0, 2), iata: null, lat: null, lng: null,
});
const times = (planned = null, estimated = planned, actual = null) => ({planned, estimated, predicted: null, actual});
const ship = (name, voyage) => ({mode: 'vessel', vessel: {name}, voyage});

export function replayTracking(step) {
  if (!Number.isInteger(step) || step < 0 || step > 4) throw new RangeError('回放步骤应为 0 到 4 的整数');
  const id = 'trk_fp_replay_001', number = 'TSTU1234568';
  const status = ['loaded', 'in_transit', 'at_transshipment', 'in_transit', 'arrived'][step];
  const start = '2026-12-06T02:00:00Z', initial = '2026-12-19T06:00:00Z';
  const delayed = step >= 2, best = delayed ? '2026-12-21T00:00:00Z' : initial;
  const first = ship('FP JADE', 'FP101'), second = ship('FP CORAL', 'FP202');
  const cn = port('Shanghai', 'CNSHA', 'Asia/Shanghai');
  const sg = port('Singapore', 'SGSIN', 'Asia/Singapore');
  const india = port('Nhava Sheva', 'INNSA', 'Asia/Kolkata');
  const sequence = [
    [0, 'gate_in', start, cn, null],
    [0, 'loaded', '2026-12-07T00:00:00Z', cn, first],
    [1, 'vessel_departed', '2026-12-07T06:00:00Z', cn, first],
    [2, 'transshipment_discharged', '2026-12-13T02:00:00Z', sg, first],
    [3, 'transshipment_loaded', delayed ? '2026-12-15T02:00:00Z' : '2026-12-13T08:00:00Z', sg, second],
    [3, 'vessel_departed', delayed ? '2026-12-15T06:00:00Z' : '2026-12-13T12:00:00Z', sg, second],
    [4, 'vessel_arrived', best, india, second],
  ];
  const updated = sequence.filter(([phase]) => phase <= step).at(-1)[2];
  const milestones = {};
  const events = sequence.map(([phase, code, at, location, transport], index) => {
    const actual = phase <= step;
    if (actual) milestones[code] ??= {actual: at};
    return {
      id: 'evt_fp_replay_' + index, object: 'event', tracking_id: id, container_number: number,
      code, classifier: actual ? 'actual' : 'estimated', occurred_at: at, local_time: null, location,
      facility: null, transport, standard_code: null, description: null, received_at: actual ? at : updated,
    };
  });
  const schedule = (phase, planned, estimate = planned) => times(planned, estimate, step >= phase ? estimate : null);
  const origin = {location: cn, facility: null, arrival: times(), departure: schedule(1, sequence[2][2])};
  const transfer = {location: sg, facility: null, arrival: schedule(2, '2026-12-13T00:00:00Z'),
    departure: schedule(3, '2026-12-13T12:00:00Z', sequence[5][2])};
  const destination = {location: india, facility: null, arrival: schedule(4, initial, best), departure: times()};
  const leg = (sequence, a, b, transport) => ({
    sequence, transport_mode: 'vessel', from: a.location, to: b.location, vessel: transport.vessel,
    voyage: transport.voyage, departure: a.departure, arrival: b.arrival,
  });
  return {
    id, object: 'tracking', livemode: false, mode: 'ocean', identifier: {type: 'container', number},
    carrier: {code: null, name: 'FreightPilot 演示船司'}, remarks: [], reference: null, tags: [],
    metadata: {source: 'freightpilot_local_replay'}, status, flags: delayed ? ['delayed'] : [],
    lifecycle: {state: 'active', reason: null, started_at: start, completed_at: null, expires_at: null, search_ends_at: null},
    route: {origin, port_of_loading: origin, transshipments: [transfer], port_of_discharge: destination, destination},
    eta: {target: 'port_of_discharge', ...destination.arrival, best, initial, delay_minutes: delayed ? 42 * 60 : 0},
    legs: [leg(1, origin, transfer, first), {...leg(2, transfer, destination, second), transshipment: true}],
    containers: [{
      number, iso_code: '45G1', size_type: '40HC', leasing_company: null, status,
      lifecycle: {state: 'active', reason: null, activated_at: start, completed_at: null},
      current_vessel: step < 2 ? first.vessel : step === 3 ? second.vessel : null, milestones,
      detention: {origin: null, destination: null}, free_time: null,
    }],
    events, freshness: {last_checked_at: updated, last_changed_at: updated, next_check_at: null},
    share: {enabled: false}, created_at: start, updated_at: updated,
  };
}
