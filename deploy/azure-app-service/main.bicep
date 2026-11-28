// Sendie on Azure App Service (Linux); see the README's Deployment section for the full sequence.
targetScope = 'resourceGroup'

@description('Globally unique app name; the default hostname is <appName>.azurewebsites.net.')
@minLength(2)
@maxLength(60)
param appName string

param location string = resourceGroup().location

@description('Plan size. Basic or higher is required for Always On and managed certificates.')
@allowed(['B1', 'B2', 'B3', 'S1', 'S2', 'S3', 'P0v3', 'P1v3', 'P2v3'])
param skuName string = 'B1'

@description('Discord OAuth2 client ID.')
param discordClientId string

@description('Discord OAuth2 client secret; stored only in Key Vault.')
@secure()
param discordClientSecret string

@description('Custom hostname already bound with a certificate, or empty. When set, the default hostname serves only /health.')
param customDomain string = ''

var defaultHostname = '${appName}.azurewebsites.net'
var keyVaultSecretsUser = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
var baseSettings = [
  { name: 'ASPNETCORE_ENVIRONMENT', value: 'Production' }
  { name: 'ASPNETCORE_CONTENTROOT', value: '/home/site/wwwroot' }
  { name: 'ASPNETCORE_HOSTINGSTARTUPASSEMBLIES', value: 'Sendie.ClientHosting' }
  { name: 'DOTNET_ADDITIONAL_DEPS', value: '/home/site/wwwroot/Sendie.ClientHosting.deps.json' }
  { name: 'WEBSITE_RUN_FROM_PACKAGE', value: '1' }
  { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
  { name: 'DataDirectory', value: '/home/data/sendie' }
  { name: 'Discord__ClientId', value: discordClientId }
  { name: 'Discord__ClientSecret', value: '@Microsoft.KeyVault(SecretUri=${vault.properties.vaultUri}secrets/${secret.name})' }
]
var hostSettings = empty(customDomain) ? [] : [{ name: 'SendieHosting__HealthOnlyHost', value: defaultHostname }]

resource plan 'Microsoft.Web/serverfarms@2024-11-01' = {
  name: '${appName}-plan'
  location: location
  kind: 'linux'
  sku: { name: skuName, capacity: 1 }
  properties: { reserved: true }
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-${uniqueString(resourceGroup().id, appName)}'
  location: location
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enablePurgeProtection: true
    softDeleteRetentionInDays: 7
  }
}

resource secret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'discord-client-secret'
  properties: { value: discordClientSecret }
}

resource site 'Microsoft.Web/sites@2024-11-01' = {
  name: appName
  location: location
  kind: 'app,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    clientAffinityEnabled: true
    siteConfig: {
      linuxFxVersion: 'DOTNETCORE|10.0'
      appCommandLine: 'dotnet /home/site/wwwroot/Sendie.Server.dll'
      alwaysOn: true
      webSocketsEnabled: true
      http20Enabled: true
      healthCheckPath: '/health'
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: concat(baseSettings, hostSettings)
    }
  }

  // Deployments use Microsoft Entra sign-in (az webapp deploy), not publishing passwords.
  resource ftpAuth 'basicPublishingCredentialsPolicies' = {
    name: 'ftp'
    properties: { allow: false }
  }
  resource scmAuth 'basicPublishingCredentialsPolicies' = {
    name: 'scm'
    properties: { allow: false }
  }
}

resource secretRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: secret
  name: guid(secret.id, site.id, keyVaultSecretsUser)
  properties: {
    roleDefinitionId: keyVaultSecretsUser
    principalId: site.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

output defaultHostname string = defaultHostname
@description('Value for the asuid.<subdomain> TXT record that proves custom domain ownership.')
output customDomainVerificationId string = site.properties.customDomainVerificationId
