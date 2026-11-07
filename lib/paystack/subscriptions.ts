import { paystackPost, paystackGet } from "./client";
import { getCustomer } from "./customers";

export interface PaystackSubscription {
  id: number;
  subscription_code: string;
  email_token: string;
  status: string;
  next_payment_date: string;
  customer: {
    customer_code: string;
    email: string;
  };
  plan: {
    plan_code: string;
    name: string;
  };
}

export async function findPaystackSubscription(
  customerCode: string,
  planCode: string,
  currentPeriodEnd?: Date | null
): Promise<PaystackSubscription | null> {
  const customer = await getCustomer(customerCode);
  const activeMatches: PaystackSubscription[] = [];
  const cancelledMatches: PaystackSubscription[] = [];

  for (let page = 1; page <= 100; page++) {
    const query = new URLSearchParams({
      customer: String(customer.id),
      perPage: "100",
      page: String(page),
    });
    const res = await paystackGet<PaystackSubscription[]>(
      `/subscription?${query.toString()}`
    );

    for (const subscription of res.data) {
      if (
        subscription.customer?.customer_code !== customerCode ||
        subscription.plan?.plan_code !== planCode
      ) {
        continue;
      }

      const status = subscription.status.toLowerCase().replace(/_/g, "-");
      if (["active", "non-renewing"].includes(status)) {
        activeMatches.push(subscription);
      } else if (["cancelled", "canceled"].includes(status)) {
        cancelledMatches.push(subscription);
      }
    }

    if (page >= (res.meta?.pageCount ?? (res.data.length < 100 ? page : 100))) {
      break;
    }
  }

  const selectUniqueMatch = (matches: PaystackSubscription[]): PaystackSubscription | null => {
    if (matches.length === 1) {
      return matches[0] ?? null;
    }
    if (!currentPeriodEnd || matches.length < 2) {
      return null;
    }

    const expectedTime = currentPeriodEnd.getTime();
    const closest = matches
      .map((subscription) => ({
        subscription,
        difference: Math.abs(new Date(subscription.next_payment_date).getTime() - expectedTime),
      }))
      .filter(({ difference }) => Number.isFinite(difference) && difference <= 3 * 24 * 60 * 60 * 1000)
      .sort((a, b) => a.difference - b.difference);

    const bestMatch = closest[0];
    const secondMatch = closest[1];
    if (
      !bestMatch ||
      (secondMatch && bestMatch.difference === secondMatch.difference)
    ) {
      return null;
    }

    return bestMatch.subscription;
  };

  if (activeMatches.length > 0) {
    return selectUniqueMatch(activeMatches);
  }
  return selectUniqueMatch(cancelledMatches);
}

export async function createSubscription(params: {
  customerCode: string;
  planCode: string;
  startDate?: string;
}): Promise<PaystackSubscription> {
  const body: Record<string, unknown> = {
    customer: params.customerCode,
    plan: params.planCode,
  };
  if (params.startDate) {
    body.start_date = params.startDate;
  }

  const res = await paystackPost<PaystackSubscription>("/subscription", body);
  return res.data;
}

export async function cancelSubscription(
  subscriptionCode: string,
  emailToken: string
): Promise<boolean> {
  const res = await paystackPost<{ message: string }>("/subscription/disable", {
    code: subscriptionCode,
    token: emailToken,
  });
  return res.status;
}

export async function enableSubscription(
  subscriptionCode: string,
  emailToken: string
): Promise<boolean> {
  const res = await paystackPost<{ message: string }>("/subscription/enable", {
    code: subscriptionCode,
    token: emailToken,
  });
  return res.status;
}

export async function getSubscription(subscriptionCode: string): Promise<PaystackSubscription> {
  const res = await paystackGet<PaystackSubscription>(`/subscription/${subscriptionCode}`);
  return res.data;
}
