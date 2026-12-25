output "access_client_id" {
  description = "CF-Access-Client-Id header value for activity-hub scripts"
  value       = cloudflare_zero_trust_access_service_token.automation.client_id
}

output "access_client_secret" {
  description = "CF-Access-Client-Secret header value for activity-hub scripts"
  value       = cloudflare_zero_trust_access_service_token.automation.client_secret
  sensitive   = true
}
