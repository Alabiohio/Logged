import { pgTable, text, timestamp, boolean, integer, numeric, index, uniqueIndex } from "drizzle-orm/pg-core";

export const users = pgTable("user", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	email: text("email").notNull().unique(),
	emailVerified: boolean("email_verified").notNull(),
	image: text("image"),
	username: text("username").unique(),
	displayUsername: text("display_username"),
	role: text("role").notNull().default("user"),
	twoFactorEnabled: boolean("two_factor_enabled").default(false),
	createdAt: timestamp("created_at").notNull(),
	updatedAt: timestamp("updated_at").notNull()
});

export const sessions = pgTable("session", {
	id: text("id").primaryKey(),
	expiresAt: timestamp("expires_at").notNull(),
	token: text("token").notNull().unique(),
	createdAt: timestamp("created_at").notNull(),
	updatedAt: timestamp("updated_at").notNull(),
	ipAddress: text("ip_address"),
	userAgent: text("user_agent"),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" })
});

export const accounts = pgTable("account", {
	id: text("id").primaryKey(),
	accountId: text("account_id").notNull(),
	providerId: text("provider_id").notNull(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	accessToken: text("access_token"),
	refreshToken: text("refresh_token"),
	idToken: text("id_token"),
	accessTokenExpiresAt: timestamp("access_token_expires_at"),
	refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
	scope: text("scope"),
	password: text("password"),
	createdAt: timestamp("created_at").notNull(),
	updatedAt: timestamp("updated_at").notNull()
});

export const verifications = pgTable("verification", {
	id: text("id").primaryKey(),
	identifier: text("identifier").notNull(),
	value: text("value").notNull(),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at"),
	updatedAt: timestamp("updated_at")
});

export const twoFactors = pgTable("two_factor", {
	id: text("id").primaryKey(),
	secret: text("secret").notNull(),
	backupCodes: text("backup_codes").notNull(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	verified: boolean("verified").notNull().default(true),
	failedVerificationCount: integer("failed_verification_count").notNull().default(0),
	lockedUntil: timestamp("locked_until"),
}, (table) => [
	index("two_factor_user_id_idx").on(table.userId),
	index("two_factor_secret_idx").on(table.secret),
]);

export const userPreferences = pgTable("user_preferences", {
    userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    emailNotifications: boolean("email_notifications").notNull().default(true),
    errorAlerts: boolean("error_alerts").notNull().default(true),
    weeklyDigest: boolean("weekly_digest").notNull().default(false),
    logRetentionDays: integer("log_retention_days").notNull().default(90),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
});

export const userBillingPreferences = pgTable("user_billing_preferences", {
    userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    paygEnabled: boolean("payg_enabled").notNull().default(true),
    paygSpendingLimit: integer("payg_spending_limit"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
});

export const billingProfiles = pgTable("billing_profiles", {
    userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    billingType: text("billing_type").notNull().default("individual"),
    fullName: text("full_name"),
    email: text("email"),
    phone: text("phone"),
    companyName: text("company_name"),
    taxId: text("tax_id"),
    addressLine1: text("address_line_1"),
    addressLine2: text("address_line_2"),
    city: text("city"),
    region: text("region"),
    postalCode: text("postal_code"),
    country: text("country"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
});

export const projects = pgTable("project", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    website: text("website"),
    isArchived: boolean("is_archived").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
});

export const apiKeys = pgTable("api_key", {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    environment: text("environment").notNull(), // 'development', 'staging', 'production'
    key: text("key").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
}, (table) => [
    index("api_key_project_idx").on(table.projectId),
    index("api_key_hash_idx").on(table.keyHash)
]);

export const logs = pgTable(
    "log",
    {
        id: text("id").primaryKey(),
        projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),

        level: text("level").notNull(),        // debug | info | success | warn | error
        message: text("message").notNull(),
        metadata: text("metadata"),            // JSON string

        environment: text("environment"),      // development | staging | production
        source: text("source"),               // server | client | edge

        url: text("url"),
        pathname: text("pathname"),
        userAgent: text("user_agent"),
        ipAddress: text("ip_address"),

        stack: text("stack"),

        timestamp: timestamp("timestamp"),     // client-supplied event time (optional)
        createdAt: timestamp("created_at").notNull().defaultNow()
    },
    (table) => [
        index("log_project_id_idx").on(table.projectId),
        index("log_created_at_idx").on(table.createdAt),
        index("log_level_idx").on(table.level),
        index("log_environment_idx").on(table.environment),
        index("log_project_created_idx").on(table.projectId, table.createdAt),
        index("log_project_level_idx").on(table.projectId, table.level),
        index("log_project_env_idx").on(table.projectId, table.environment),
    ]
);

export const feedbacks = pgTable("feedback", {
    id: text("id").primaryKey(),
    category: text("category").notNull(),
    rating: integer("rating"),
    message: text("message").notNull(),
    email: text("email").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    isAnonymous: boolean("is_anonymous").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow()
});

export const settings = pgTable("settings", {
    id: text("id").primaryKey(),
    key: text("key").notNull().unique(),
    value: text("value").notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
});

export const plans = pgTable("plans", {
    id: text("id").primaryKey(),
    name: text("name").notNull().unique(),
    displayName: text("display_name").notNull(),
    description: text("description"),
    isActive: boolean("is_active").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    paygEnabled: boolean("payg_enabled").notNull().default(false),
    price: integer("price").notNull(),
    currency: text("currency").notNull().default("NGN"),
    interval: text("interval"),
    includedLogs: integer("included_logs").notNull(),
    projectLimit: integer("project_limit").notNull(),
    retentionDays: integer("retention_days").notNull(),
    paystackPlanCode: text("paystack_plan_code"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
});

export const subscriptions = pgTable("subscriptions", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    planId: text("plan_id").notNull().references(() => plans.id),
    status: text("status").notNull(),
    paystackCustomerCode: text("paystack_customer_code"),
    paystackSubscriptionCode: text("paystack_subscription_code"),
    paystackPlanCode: text("paystack_plan_code"),
    currentPeriodStart: timestamp("current_period_start"),
    currentPeriodEnd: timestamp("current_period_end"),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    endNoticeSentAt: timestamp("end_notice_sent_at"),
    subscriptionEndedNoticeSentAt: timestamp("subscription_ended_notice_sent_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
}, (table) => [
    uniqueIndex("subscriptions_user_id_idx").on(table.userId)
]);

export const walletAccounts = pgTable("wallet_accounts", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    balance: integer("balance").notNull().default(0),
    currency: text("currency").notNull().default("NGN"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
}, (table) => [
    uniqueIndex("wallet_accounts_user_id_idx").on(table.userId)
]);

export const walletTransactions = pgTable("wallet_transactions", {
    id: text("id").primaryKey(),
    walletId: text("wallet_id").notNull().references(() => walletAccounts.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    amount: integer("amount").notNull(),
    balanceBefore: integer("balance_before").notNull(),
    balanceAfter: integer("balance_after").notNull(),
    currency: text("currency").notNull().default("NGN"),
    status: text("status").notNull(),
    provider: text("provider"),
    providerReference: text("provider_reference"),
    idempotencyKey: text("idempotency_key").notNull(),
    metadata: text("metadata"),
    createdAt: timestamp("created_at").notNull().defaultNow()
}, (table) => [
    uniqueIndex("wallet_transactions_idempotency_idx").on(table.idempotencyKey),
    uniqueIndex("wallet_transactions_provider_reference_idx").on(table.providerReference)
]);

export const usage = pgTable("usage", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start").notNull(),
    periodEnd: timestamp("period_end").notNull(),
    logsCount: integer("logs_count").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
}, (table) => [
    uniqueIndex("usage_user_period_start_idx").on(table.userId, table.periodStart)
]);

export const paygUsage = pgTable("payg_usage", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id").notNull().references(() => subscriptions.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start").notNull(),
    periodEnd: timestamp("period_end").notNull(),
    includedLogs: integer("included_logs").notNull(),
    actualLogs: integer("actual_logs").notNull(),
    billableLogs: integer("billable_logs").notNull(),
    billableUnits: numeric("billable_units", { precision: 10, scale: 4 }).notNull(),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull().default("NGN"),
    status: text("status").notNull(),
    paystackRef: text("paystack_ref"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow()
});

export const billingEvents = pgTable("billing_events", {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    provider: text("provider").notNull(),
    providerEventId: text("provider_event_id").notNull().unique(),
    payload: text("payload"),
    processedAt: timestamp("processed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow()
}, (table) => [
    index("billing_events_provider_event_id_idx").on(table.providerEventId)
]);
