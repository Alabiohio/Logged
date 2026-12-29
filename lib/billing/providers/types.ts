export interface CustomerParams {
  email: string;
  name?: string;
  phone?: string;
}

export interface CheckoutParams {
  email: string;
  name?: string;
  phone?: string;
  amount: number; // in the currency's minor unit
  currency?: string;
  planCode?: string;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface ChargeAuthorizationParams {
  authorizationCode: string;
  email: string;
  country?: string;
  amount: number; // in the currency's minor unit
  currency?: string;
  metadata?: Record<string, unknown>;
}

export interface ParsedWebhookEvent {
  eventType: string;
  providerEventId: string;
  userId?: string;
  customerCode?: string;
  subscriptionCode?: string;
  planCode?: string;
  authorizationCode?: string;
  metadata?: Record<string, unknown>;
  raw: unknown;
}

export interface VerifiedTransaction {
  status: string;
  reference: string;
  amount: number;
  currency: string;
  metadata?: Record<string, unknown>;
  customerCode?: string;
  subscriptionCode?: string;
  planCode?: string;
  authorizationCode?: string;
}

export interface ProviderRefund {
  id: string;
  status: string;
  amount: number;
  transactionId?: string;
  reference?: string;
}

export interface PaymentProvider {
  name: string; // e.g. "paystack" or "flutterwave"

  createCustomer?(params: CustomerParams): Promise<{ customerCode: string }>;

  initializeCheckout(params: CheckoutParams): Promise<{
    authorizationUrl: string;
    reference: string;
  }>;

  chargeAuthorization(params: ChargeAuthorizationParams): Promise<{
    reference: string;
  }>;

  setSubscriptionAutoRenew(subscriptionCode: string, enabled: boolean): Promise<boolean>;

  verifyTransaction(transactionId: string): Promise<VerifiedTransaction>;

  refundTransaction?(params: {
    transactionId: string;
    amount?: number;
    comments: string;
    callbackUrl: string;
  }): Promise<ProviderRefund>;

  getRefund?(refundId: string): Promise<ProviderRefund>;

  verifyWebhookSignature(rawBody: string, signature: string | null): boolean;

  parseWebhookEvent(rawBody: string): ParsedWebhookEvent;
}
