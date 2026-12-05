targetScope = 'resourceGroup'

param name string
param location string
param httpsSourcePrefixes string[] = []

var https = {
  name: 'allow-selected-https'
  properties: {
    priority: 100
    direction: 'Inbound'
    access: 'Allow'
    protocol: 'Tcp'
    sourcePortRange: '*'
    sourceAddressPrefixes: httpsSourcePrefixes
    destinationPortRange: '443'
    destinationAddressPrefix: '*'
  }
}
var deny = {
  name: 'deny-other-inbound'
  properties: {
    priority: 200
    direction: 'Inbound'
    access: 'Deny'
    protocol: '*'
    sourcePortRange: '*'
    destinationPortRange: '*'
    sourceAddressPrefix: '*'
    destinationAddressPrefix: '*'
  }
}

resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: name
  location: location
  properties: {
    securityRules: empty(httpsSourcePrefixes) ? [deny] : [https, deny]
  }
}
output id string = nsg.id
