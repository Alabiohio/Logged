# Logged – Feature Expansion Implementation Plan

**Product:** Logged  
**Project:** Monitoring & Observability Expansion  
**Document Type:** Technical Implementation Plan  
**Business Model:** Freemium

---

# 1. Project Objective

Expand Logged from an application logging and debugging platform into a unified application observability and monitoring platform.

The expansion introduces seven major features:

1. Uptime Monitoring
2. Cron Job Monitoring & Keep-Alive
3. SSL & Domain Monitoring
4. Status Pages
5. API Health Checks
6. Database Health Monitoring
7. Smart Alerts

The implementation will prioritize shared infrastructure, reusable monitoring components, efficient background processing and scalable usage management.

# 2. Existing Technology Stack

The implementation should build on Logged's existing technologies.

| Layer | Technology |
|---|---|
| Frontend | Next.js |
| Language | TypeScript |
| Database | Neon PostgreSQL |
| ORM | Drizzle ORM |
| Authentication | Better Auth |
| Styling | Tailwind CSS |
| Hosting | Vercel |
| Background processing | Dedicated workers |
| Scheduling | Centralized scheduler |
| Notifications | Email initially; Discord and Slack integrations later |

### Infrastructure consideration

Vercel should primarily handle the application frontend and API routes.

Long-running monitoring processes should run in a separate worker environment. This avoids relying on short-lived serverless functions for persistent scheduling and monitoring workloads.

The worker infrastructure should be independently deployable and scalable.

# 3. System Architecture

The seven features should share a common monitoring infrastructure.

## 3.1 Architecture Overview

```text
                    LOGGED
                       |
          +------------+------------+
          |                         |
     Next.js App                API Layer
          |                         |
          +------------+------------+
                       |
                 PostgreSQL
                    Neon
                       |
             Monitoring Scheduler
                       |
                 Task Queue
                       |
                Worker System
                       |
       +---------------+---------------+
       |       |       |       |       |
     HTTP    Cron    SSL/DNS  Database  API
    Checks  Checks   Checks   Checks   Checks
       |       |       |       |       |
       +---------------+---------------+
                       |
                Result Processor
                       |
          +------------+------------+
          |            |            |
       History      Alert Engine  Incident Engine
                       |
               Notification Engine
                       |
             Email / Discord / Slack
```

## 3.2 Shared Infrastructure Components

### A. Scheduler

Responsible for determining which monitoring tasks need to execute.

Responsibilities:
- Find monitoring tasks that are due.
- Respect configured check intervals.
- Schedule recurring keep-alive requests.
- Schedule cron heartbeat evaluations.
- Schedule SSL and domain checks.
- Prevent duplicate task execution.
- Respect plan limits.

### B. Task Queue

Responsible for managing monitoring jobs before execution.

Responsibilities:
- Queue scheduled checks.
- Support task priorities.
- Prevent duplicate execution.
- Handle retries.
- Track pending, processing, completed and failed jobs.

Use a queue with durable job storage and worker coordination. Redis with BullMQ is a potential implementation.

### C. Worker System

Responsible for executing actual monitoring operations.

Worker categories:
- HTTP monitoring worker.
- Cron monitoring worker.
- SSL and DNS monitoring worker.
- Database monitoring worker.
- API validation worker.
- Notification worker.

Workers should be stateless where practical and horizontally scalable.

### D. Result Processor

Responsible for processing monitoring results.

Responsibilities:
- Save execution results.
- Update current monitor status.
- Calculate response times.
- Identify state changes.
- Trigger alert evaluation.
- Update incident records.
- Update uptime statistics.

### E. Alert Engine

Responsible for determining whether an event requires a notification.

It should support:
- Threshold-based alerts.
- Consecutive failure conditions.
- Recovery notifications.
- Cooldown periods.
- Alert deduplication.
- Notification routing.

# 4. Database Design

Use Drizzle ORM and PostgreSQL.

The new features should have dedicated tables while sharing common project, user and notification relationships where appropriate.

## 4.1 Core Monitoring Tables

### monitors

Stores the configuration of monitored resources.

Suggested fields:
- id
- project_id
- name
- type
- target
- configuration (JSONB)
- interval_seconds
- timeout_seconds
- status
- last_checked_at
- next_check_at
- created_at
- updated_at

Monitor types:
- uptime
- api
- ssl
- domain
- database

### monitor_checks

Stores individual monitoring executions.

Suggested fields:
- id
- monitor_id
- status
- response_code
- response_time_ms
- error_message
- result_metadata (JSONB)
- checked_at
- created_at

### cron_jobs

Stores cron monitoring and keep-alive configurations.

Suggested fields:
- id
- project_id
- name
- mode
- target_url
- method
- headers (encrypted JSONB)
- request_body (encrypted where necessary)
- schedule
- interval_seconds
- expected_grace_period_seconds
- timeout_seconds
- last_execution_at
- next_execution_at
- enabled
- created_at
- updated_at

Modes:
- keep_alive
- heartbeat_monitoring

### cron_executions

Stores cron execution and heartbeat history.

Suggested fields:
- id
- cron_job_id
- execution_type
- status
- response_code
- response_time_ms
- error_message
- executed_at

### alert_rules

Stores user-defined notification conditions.

Suggested fields:
- id
- project_id
- name
- event_type
- conditions (JSONB)
- notification_channels
- enabled
- cooldown_seconds
- created_at
- updated_at

### alert_events

Stores detected alert events.

Suggested fields:
- id
- project_id
- alert_rule_id
- source_type
- source_id
- event_type
- severity
- message
- status
- triggered_at
- resolved_at

### notification_channels

Stores configured notification destinations.

Suggested fields:
- id
- user_id
- project_id
- type
- configuration (encrypted JSONB)
- enabled
- created_at

### notification_deliveries

Stores individual notification attempts.

Suggested fields:
- id
- alert_event_id
- channel_id
- status
- attempts
- error_message
- delivered_at
- created_at

### incidents

Stores service incidents.

Suggested fields:
- id
- project_id
- title
- description
- severity
- status
- started_at
- resolved_at
- created_at

## 4.2 Additional Tables

| Table | Purpose |
|---|---|
| status_pages | Public status page configuration |
| status_page_components | Components displayed on status pages |
| status_page_incidents | Incident associations with status pages |
| domain_monitors | Domain registration monitoring |
| ssl_certificates | SSL certificate information |
| database_monitors | Database connection monitoring configuration |
| database_checks | Database monitoring history |
| api_assertions | API response validation rules |
| usage_records | Subscription usage accounting |
| monitor_maintenance_windows | Scheduled monitoring maintenance |

Use foreign keys, indexes and appropriate cascading rules.

All user-owned resources must be scoped to the correct account and project.

# 5. Feature Implementation

## Phase 1 – Uptime Monitoring

**Priority: Critical**

Build uptime monitoring first because it establishes the foundation for other monitoring features.

### Backend
1. Create monitor management APIs.
2. Implement monitor creation, editing, deletion and pausing.
3. Implement scheduled HTTP checks.
4. Execute requests through monitoring workers.
5. Record HTTP status codes.
6. Measure response times.
7. Detect successful and failed checks.
8. Maintain current monitor status.
9. Calculate uptime percentages.
10. Implement monitoring history.

### Frontend
Create:
- Uptime overview page.
- Monitor list.
- Monitor creation form.
- Monitor details page.
- Response-time chart.
- Uptime history.
- Monitor configuration page.

### Initial configuration
- HTTP and HTTPS support.
- GET requests initially.
- Configurable check intervals.
- Configurable timeouts.
- Redirect handling.
- Basic failure detection.

### Acceptance criteria
- Users can create and manage monitors.
- Checks execute automatically.
- Results are saved.
- Downtime and recovery are detected.
- Uptime statistics are calculated correctly.

## Phase 2 – Smart Alerts

**Priority: Critical**

Build the alerting system as shared infrastructure for the existing logging product and all monitoring features.

### Backend
1. Create alert rules.
2. Implement an event evaluation engine.
3. Support consecutive failure conditions.
4. Implement alert deduplication.
5. Implement cooldown periods.
6. Support recovery events.
7. Create notification delivery workers.
8. Record notification attempts and outcomes.

### Initial notification channels
- Email.

### Later integrations
- Discord.
- Slack.
- Webhooks.

### Frontend
Create:
- Alert rules page.
- Alert rule creation form.
- Notification channel settings.
- Alert history.
- Alert details.
- Notification delivery history.

### Acceptance criteria
- Users can configure alert rules.
- Failed monitors can trigger notifications.
- Recovery can trigger notifications.
- Duplicate notifications are controlled.
- Notification history is accessible.

## Phase 3 – Cron Job Monitoring & Keep-Alive

**Priority: High**

Implement two modes under one Cron Jobs feature.

### A. Keep-Alive

Users should be able to configure recurring HTTP requests to external endpoints.

Backend:
1. Create keep-alive job management APIs.
2. Allow URL configuration.
3. Support HTTP methods.
4. Support custom headers.
5. Support optional request bodies.
6. Add scheduling support.
7. Execute requests through workers.
8. Record execution history.
9. Implement failure handling.
10. Integrate with Smart Alerts.

Frontend:
- Cron Jobs overview.
- Create Keep-Alive job.
- Configure request settings.
- Configure schedule.
- Execution history.
- Enable/disable controls.

### B. Cron Job Monitoring

Users should be able to monitor scheduled jobs in their own applications.

Implementation:
1. Generate unique check-in tokens.
2. Provide a check-in endpoint.
3. Allow users to configure expected schedules.
4. Receive application heartbeats.
5. Calculate expected next check-in times.
6. Detect missed executions.
7. Track successful check-ins.
8. Trigger missed-job alerts.

Example check-in endpoint:

POST /api/v1/cron/check-in/{token}

The token must be securely generated and treated as a secret.

### Acceptance criteria
- Users can configure recurring HTTP requests.
- Keep-alive requests execute automatically.
- Developers can send heartbeat requests.
- Missed executions are detected.
- Both modes have execution history.
- Failures integrate with Smart Alerts.

## Phase 4 – SSL & Domain Monitoring

**Priority: High**

### SSL Monitoring

1. Allow users to register domains for monitoring.
2. Resolve domain DNS records.
3. Establish TLS connections.
4. Retrieve certificate information.
5. Check certificate validity.
6. Extract expiration dates.
7. Detect invalid certificates.
8. Schedule recurring checks.
9. Trigger expiration alerts.

### Domain Monitoring

1. Retrieve available registration information.
2. Extract expiration dates where supported.
3. Track registration status.
4. Detect approaching expiration.
5. Send reminders.

Note: Domain registration information depends on the availability and reliability of RDAP/WHOIS data. Some registrars restrict or do not expose certain information.

### Frontend
- SSL overview.
- Domain monitoring list.
- Certificate details.
- Expiration timeline.
- Domain details.

### Acceptance criteria
- Users can register domains.
- Certificates are checked automatically.
- Expiration dates are recorded.
- Expiration notifications work.

## Phase 5 – API Health Checks

**Priority: High**

Extend the HTTP monitoring engine to support advanced API validation.

### Backend

1. Support GET, POST, PUT, PATCH and DELETE.
2. Support custom headers.
3. Support authentication configuration.
4. Support request bodies.
5. Support configurable expected status codes.
6. Validate response content.
7. Support JSON field assertions.
8. Measure response latency.
9. Record validation failures.
10. Integrate with Smart Alerts.

### Frontend
- API monitor creation.
- Request configuration.
- Authentication configuration.
- Response validation settings.
- Request history.
- Response inspection.

### Acceptance criteria
- Users can configure API requests.
- Responses are validated against expectations.
- Failed assertions are recorded.
- Performance information is available.

## Phase 6 – Status Pages

**Priority: Medium**

Allow users to communicate application availability publicly.

### Backend

1. Create status page management.
2. Support multiple components.
3. Associate components with monitors.
4. Calculate component status.
5. Create incident management APIs.
6. Support incident updates.
7. Support scheduled maintenance.
8. Expose public status APIs.
9. Implement public access without authentication.

### Frontend

Private dashboard:
- Status page management.
- Component management.
- Incident creation.
- Incident updates.
- Maintenance scheduling.
- Appearance settings.

Public page:
- Overall service status.
- Component availability.
- Uptime history.
- Active incidents.
- Incident history.
- Maintenance announcements.

### Acceptance criteria
- Users can publish status pages.
- Components reflect monitoring results.
- Incidents can be published.
- Recovery updates are reflected publicly.

## Phase 7 – Database Health Monitoring

**Priority: Medium**

Allow users to monitor database connectivity and basic performance.

### Initial supported databases
- PostgreSQL.
- MySQL.

Additional engines can be introduced later.

### Backend

1. Implement secure database connection configuration.
2. Support encrypted credential storage.
3. Execute lightweight connectivity checks.
4. Measure connection latency.
5. Support safe test queries.
6. Measure query execution time.
7. Record connection failures.
8. Integrate with Smart Alerts.

### Frontend
- Database monitor creation.
- Connection configuration.
- Connection test.
- Health overview.
- Connection history.
- Query latency history.

### Security requirements
- Encrypt credentials at rest.
- Never expose database passwords to the frontend after saving.
- Restrict outbound connections.
- Prevent access to internal/private network addresses.
- Use least-privilege database credentials.
- Apply strict query execution timeouts.

### Acceptance criteria
- Users can configure supported database monitors.
- Connectivity checks execute automatically.
- Latency is recorded.
- Connection failures trigger alerts.

# 6. Background Processing Infrastructure

The monitoring engine is central to the entire expansion.

It should be implemented before or alongside the first monitoring feature.

## 6.1 Scheduling

The scheduler should:
- Find tasks whose next_check_at is due.
- Queue them for execution.
- Prevent duplicate scheduling.
- Update the next execution time.
- Respect disabled monitors.
- Respect account usage limits.

Use database-backed scheduling or a durable queue with PostgreSQL as the source of truth.

## 6.2 Worker execution

Workers should:
- Claim queued tasks safely.
- Execute the relevant check.
- Enforce timeouts.
- Record execution results.
- Handle failures.
- Retry only where appropriate.
- Release task locks.

## 6.3 Reliability

Implement:
- Worker health monitoring.
- Job timeouts.
- Retry policies.
- Dead-letter handling.
- Graceful shutdown.
- Duplicate execution protection.
- Queue backlog monitoring.

## 6.4 Security

Monitoring creates an outbound-request capability, so SSRF protection is essential.

Implement:
- Block private and loopback IP addresses.
- Block cloud metadata endpoints.
- Validate DNS resolutions.
- Revalidate resolved IPs before connecting.
- Restrict redirect destinations.
- Apply request timeouts and response-size limits.
- Encrypt secrets and credentials.
- Rate-limit monitoring requests.

Never allow users to use Logged as an unrestricted proxy into internal networks.

# 7. Freemium Usage Management

Introduce centralized usage enforcement.

Each feature should have usage limits determined by the subscription plan.

Potential usage dimensions:

| Feature | Usage metric |
|---|---|
| Logs | Monthly log ingestion |
| Uptime | Active monitor count and check frequency |
| Cron Keep-Alive | Scheduled requests per month |
| Cron Monitoring | Active heartbeat jobs |
| SSL & Domain | Monitored domains |
| Status Pages | Published status pages |
| API Health | Active API checks |
| Database Health | Active database monitors |
| Smart Alerts | Notification volume and integrations |

### Implementation

1. Create subscription plan definitions.
2. Create usage tracking.
3. Track consumption by account and billing period.
4. Enforce limits before resource creation.
5. Enforce execution limits in the scheduler.
6. Display usage in the dashboard.
7. Notify users approaching limits.
8. Provide upgrade options.

Usage tracking should be centralized rather than implemented independently in every feature.

# 8. Frontend Implementation

Organize the dashboard into three primary sections.

### Observability
- Logs
- Analytics

### Monitoring
- Uptime
- Cron Jobs
- SSL & Domains
- API Health
- Database Health
- Status Pages

### Alerts
- Alert Rules
- Alert History
- Notification Channels

### Shared interface components

Build reusable components:
- Monitor status indicator.
- Monitor configuration form.
- Execution history table.
- Response-time chart.
- Uptime percentage card.
- Alert configuration form.
- Date-range selector.
- Usage limit indicator.
- Empty states.
- Loading and error states.

Maintain Logged's existing design language and dashboard conventions.

# 9. Testing Strategy

Each feature must be tested independently and as part of the shared monitoring system.

### Unit testing
- Uptime calculations.
- Scheduling calculations.
- Cron heartbeat deadlines.
- Alert conditions.
- Retry policies.
- Usage enforcement.
- Response validation.

### Integration testing
- Scheduler to queue.
- Queue to workers.
- Workers to result processor.
- Result processor to alert engine.
- Alert engine to notification delivery.
- Monitoring results to status pages.

### Failure testing
- Unreachable endpoints.
- Slow responses.
- Invalid certificates.
- Expired certificates.
- Missed cron executions.
- Database connection failures.
- Worker crashes.
- Duplicate job execution.
- Notification delivery failures.

### Security testing
- SSRF protection.
- Credential encryption.
- Authentication and authorization.
- Cross-project access prevention.
- Rate limiting.
- Public status page access restrictions.

# 10. Deployment Strategy

Deploy the expansion incrementally.

### Application
Continue deploying the Next.js application through Vercel.

### Database
Use Neon PostgreSQL with Drizzle migrations.

### Workers
Deploy dedicated worker services separately from the frontend.

### Queue
Deploy and configure a durable queue.

### Monitoring infrastructure
Introduce health checks for Logged's own scheduler, queue and workers.

### Observability
Logged must monitor itself using its own monitoring infrastructure, with an independent fallback alerting channel.

# 11. Development Milestones

| Milestone | Deliverable |
|---|---|
| 1 | Shared scheduler and worker infrastructure |
| 2 | Uptime Monitoring |
| 3 | Smart Alerts |
| 4 | Cron Monitoring & Keep-Alive |
| 5 | SSL & Domain Monitoring |
| 6 | API Health Checks |
| 7 | Status Pages |
| 8 | Database Health Monitoring |
| 9 | Freemium usage enforcement |
| 10 | Security, performance and production testing |

# 12. Definition of Completion

The expansion will be considered ready for production when:

- All seven features are accessible from the Logged dashboard.
- Monitoring tasks execute reliably.
- Execution results are stored and accessible.
- Alerts are generated and delivered correctly.
- Status pages display accurate service information.
- Subscription limits are enforced.
- Credentials and sensitive information are protected.
- Workers and queues can recover from failures.
- The platform can monitor its own infrastructure.
- Existing logging functionality continues working without regression.

---

# 13. Long-Term Direction

The seven features establish the foundation for Logged's monitoring ecosystem.

Future expansion opportunities include:
- Multi-region uptime monitoring.
- Advanced application performance monitoring.
- Distributed tracing.
- Error tracking.
- Release and deployment tracking.
- Log anomaly detection.
- Incident management automation.
- Advanced service dependency monitoring.

The long-term goal is to make Logged a unified developer platform for application logging, monitoring, debugging and reliability.

**Product positioning: Logging and monitoring for modern applications.**