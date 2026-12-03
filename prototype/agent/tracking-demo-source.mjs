const sample = {
  bill: 'DEMO-FP03-001',
  vessel: '合成演示船',
  voyage: 'DEMO-01',
  loadingPort: '宁波（演示）',
  dischargePort: '桑托斯（演示）',
  equipment: '1 × 40HQ',
  milestones: [
    {label: '订舱', marked: true},
    {label: '码头放行', marked: true},
    {label: '装船', marked: false},
  ],
  containers: [{number: 'DEMO-BOX-001', type: '40HQ', gateIn: '演示第 1 天'}],
};

export const demoTrackingSource = {
  exampleBill: sample.bill,
  async searchByBill(bill) {
    return {orders: bill === sample.bill ? [sample] : [], morePages: false};
  },
};
