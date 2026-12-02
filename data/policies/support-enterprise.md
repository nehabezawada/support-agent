---
tier: enterprise
title: Enterprise Support Guide
---

# Enterprise Support Guide

## Support channels and SLA
Enterprise customers get 24/7 phone and chat support with a 1-hour response SLA for Severity 1 incidents (service down) and 4 hours for Severity 2 (major feature broken). Every Enterprise account has a named account manager.

## SSO configuration
Enterprise supports SAML 2.0 SSO with Okta, Azure AD (Entra ID), and Google Workspace. Admins configure it under Admin Console > Security > SSO. If SSO login fails after setup, check that the ACS URL and Entity ID match exactly, and that the user is assigned to the Nimbus app in the identity provider.

## Audit logs
Enterprise admins can export audit logs for the last 365 days from Admin Console > Audit Log > Export as CSV.

## Data residency
Enterprise customers can choose US or EU data residency at contract signing. Changing residency after onboarding requires a migration scheduled by the account manager.
