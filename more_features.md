# Logged – Platform Feature Expansion

**Product:** Logged  
**Category:** Application Monitoring & Observability  
**Business Model:** Freemium

## 1. Overview

Logged is expanding beyond application logging and debugging into a broader application monitoring and observability platform.

The goal is to provide developers with a unified platform where they can monitor application activity, infrastructure health, scheduled jobs, service availability and potential failures.

The expansion introduces seven major features that complement Logged's existing logging capabilities.

---

## 2. Proposed Features

### 2.1 Uptime Monitoring

Monitor the availability and responsiveness of websites, servers and application endpoints.

**Core capabilities:**
- Monitor websites and HTTP endpoints.
- Perform scheduled availability checks.
- Track HTTP response codes.
- Measure response times and latency.
- Calculate uptime percentages.
- Maintain uptime history.
- Detect downtime and recovery.
- Trigger alerts when monitored services become unavailable.

### 2.2 Cron Job Monitoring & Keep-Alive

A dual-purpose scheduling feature that allows developers to monitor scheduled jobs and periodically send requests to external endpoints.

**A. Keep-Alive**

Allow developers to configure recurring HTTP requests to prevent supported hosted services and workers from becoming idle.

Core capabilities:
- Configure a target URL.
- Schedule recurring HTTP requests.
- Support GET, POST and other HTTP methods.
- Configure custom request headers and body.
- Set execution intervals.
- View execution history.
- Track response codes and execution results.
- Notify users when requests fail.

**B. Cron Job Monitoring**

Help developers verify that their scheduled tasks execute as expected.

Core capabilities:
- Generate unique heartbeat/check-in URLs.
- Configure expected execution schedules.
- Receive check-ins from applications.
- Detect missed or delayed executions.
- Track successful and failed check-ins.
- Notify users when scheduled jobs stop reporting.

### 2.3 SSL & Domain Monitoring

Monitor domain registration and SSL certificate validity to help developers avoid unexpected expiration and service interruptions.

**Core capabilities:**
- Monitor SSL certificate validity.
- Track certificate expiration dates.
- Detect invalid or expiring certificates.
- Monitor domain expiration dates.
- Track certificate and domain status.
- Send configurable expiration reminders.

### 2.4 Status Pages

Allow developers and businesses to publish public-facing pages showing the operational status of their applications and services.

**Core capabilities:**
- Create public status pages.
- Add multiple application components.
- Display current operational status.
- Show uptime history.
- Publish incidents.
- Publish scheduled maintenance notices.
- Display incident updates and resolution information.

### 2.5 API Health Checks

Allow developers to monitor API endpoints and verify that they are responding as expected.

**Core capabilities:**
- Monitor API endpoints.
- Support different HTTP methods.
- Configure request headers and authentication.
- Configure request bodies.
- Validate HTTP response codes.
- Validate expected response content.
- Measure response times.
- Track endpoint availability.
- Trigger alerts when checks fail.

### 2.6 Database Health Monitoring

Help developers monitor database availability and basic performance indicators.

**Core capabilities:**
- Monitor database connectivity.
- Perform scheduled connection checks.
- Measure query execution latency.
- Track connection failures.
- Monitor basic database health indicators.
- Trigger alerts when database checks fail.

Database integrations and supported metrics will depend on the database engine and the access method provided.

### 2.7 Smart Alerts

A centralized notification system that communicates important events and problems detected across Logged.

Smart Alerts should work across both the existing logging functionality and the new monitoring features.

**Core capabilities:**
- Application error notifications.
- Uptime and downtime alerts.
- Cron job failure notifications.
- Missed heartbeat notifications.
- SSL and domain expiration reminders.
- API health check failure notifications.
- Database connectivity alerts.
- Configurable alert conditions and thresholds.
- Alert history.
- Notification integrations such as email, Discord and Slack.

---

## 3. Platform Architecture

The seven features should share infrastructure rather than operate as completely independent systems.

Proposed shared components:

| Component | Responsibility |
|---|---|
| Monitoring Engine | Coordinates scheduled monitoring checks. |
| Scheduler | Determines when recurring checks and requests should execute. |
| Worker System | Executes HTTP, SSL, DNS, database and other checks. |
| Alert Engine | Evaluates results and determines when notifications are required. |
| Incident Engine | Tracks outages, incidents and service recovery. |
| Notification Engine | Delivers notifications through supported channels. |
| Monitoring Dashboard | Displays monitoring results, history and service health. |

This shared architecture will make the platform easier to extend as more monitoring capabilities are introduced.

---

## 4. Suggested Dashboard Organization

### Observability
- Logs
- Log Analytics

### Monitoring
- Uptime Monitoring
- Cron Jobs
- SSL & Domain Monitoring
- API Health Checks
- Database Health Monitoring
- Status Pages

### Alerts
- Alert Rules
- Alert History
- Notification Channels

---

## 5. Freemium Model

All seven features are part of the Logged ecosystem. Access and usage will be determined by subscription plans.

The free plan should provide meaningful access to the platform, while paid plans offer increased capacity and more advanced capabilities.

Potential usage restrictions include:

- Number of uptime monitors.
- Monitoring check intervals.
- Number of cron jobs.
- Number of scheduled keep-alive requests.
- Number of status pages.
- Number of monitored API endpoints.
- Database monitoring limits.
- Log volume and retention.
- Advanced alerting and integrations.

Users should be able to upgrade as their applications and monitoring requirements grow.

---

## 6. Suggested Development Order

1. Uptime Monitoring
2. Smart Alerts
3. Cron Job Monitoring & Keep-Alive
4. SSL & Domain Monitoring
5. API Health Checks
6. Status Pages
7. Database Health Monitoring

The development order prioritizes reusable infrastructure and features that can deliver immediate value to developers.

---

## 7. Product Vision

Logged aims to become a unified platform for application logging, debugging, monitoring and reliability.

Rather than requiring developers to subscribe to multiple disconnected services, Logged will provide a central place to understand application behaviour, detect failures, monitor availability and receive actionable notifications.

**Core positioning:** Logging and monitoring for modern applications.