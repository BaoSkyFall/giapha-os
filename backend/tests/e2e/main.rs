//! End-to-end suites against the test database (ports of the NestJS `test/*.e2e-spec.ts`).
//! Run `giapha-backend seed-test` first; every suite is skipped without `DATABASE_URL_TEST`.

mod support;

mod ai;
mod auth;
mod authz;
mod blog;
mod chat_history;
mod chat_sessions;
mod data_requests;
mod data_transfer;
mod events;
mod login_audit;
mod login_audit_retention;
mod login_history;
mod media;
mod passwords;
mod persons;
mod reload_coverage;
mod stats;
mod users;
