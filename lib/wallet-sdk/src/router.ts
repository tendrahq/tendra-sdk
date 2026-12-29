import type { PaymentRoute } from './types';

export class PaymentRouter {
  private readonly rails: PaymentRoute[] = [
    { rail: 'usdc', cost: 0.001, speed: 'fast', available: true },
    { rail: 'stripe', cost: 0.029, speed: 'fast', available: true },
    { rail: 'card', cost: 0.03, speed: 'standard', available: true },
  ];

  getBestRoute(amount: number, preference?: 'cost' | 'speed'): PaymentRoute {
    const available = this.rails.filter((r) => r.available);

    if (preference === 'speed') {
      return available.sort((a, b) => {
        const speedRank = { instant: 0, fast: 1, standard: 2 };
        return speedRank[a.speed] - speedRank[b.speed];
      })[0]!;
    }

    return available.sort((a, b) => a.cost - b.cost)[0]!;
  }

  getAllRoutes(): PaymentRoute[] {
    return this.rails.filter((r) => r.available);
  }

  calculateFee(amount: number, rail: PaymentRoute['rail']): number {
    const route = this.rails.find((r) => r.rail === rail);
    if (!route) return 0;
    return Math.round(amount * route.cost);
  }
}
