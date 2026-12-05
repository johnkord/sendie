targetScope = 'resourceGroup'

@description('Use a new VM name in a dedicated resource group; match vmHostname in the operator profile.')
@minLength(1)
@maxLength(63)
param vmHostname string
param location string = resourceGroup().location
param vmSize string
@description('An available, reviewed x64 Ubuntu 24.04 LTS image version for this region.')
param ubuntuImageVersion string
param adminUsername string
@description('Public provisioning key only. No inbound SSH, including from the VNet.')
@minLength(1)
param provisioningPublicKey string

@description('IPv4 CIDRs permitted to reach TCP 443. Empty denies all inbound traffic.')
param httpsSourcePrefixes string[] = []
param vnetPrefix string = '10.0.0.0/16'
param subnetPrefix string = '10.0.1.0/24'

module nsg 'https-nsg.bicep' = {
  params: {
    name: '${vmHostname}-nsg'
    location: location
    httpsSourcePrefixes: httpsSourcePrefixes
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${vmHostname}-vnet'
  location: location
  properties: {
    addressSpace: { addressPrefixes: [vnetPrefix] }
    subnets: [
      {
        name: 'app'
        properties: {
          addressPrefix: subnetPrefix
          defaultOutboundAccess: false
          networkSecurityGroup: { id: nsg.outputs.id }
        }
      }
    ]
  }
}

resource ip 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: '${vmHostname}-ip'
  location: location
  sku: { name: 'Standard' }
  properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4' }
}

resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = {
  name: '${vmHostname}-nic'
  location: location
  properties: {
    ipConfigurations: [
      {
        name: 'primary'
        properties: {
          privateIPAllocationMethod: 'Dynamic'
          subnet: { id: '${vnet.id}/subnets/app' }
          publicIPAddress: { id: ip.id }
        }
      }
    ]
  }
}

resource vm 'Microsoft.Compute/virtualMachines@2024-11-01' = {
  name: vmHostname
  location: location
  properties: {
    hardwareProfile: { vmSize: vmSize }
    storageProfile: {
      imageReference: {
        publisher: 'Canonical'
        offer: 'ubuntu-24_04-lts'
        sku: 'server'
        version: ubuntuImageVersion
      }
      osDisk: {
        name: '${vmHostname}-os'
        createOption: 'FromImage'
        deleteOption: 'Detach'
        diskSizeGB: 32
        managedDisk: { storageAccountType: 'StandardSSD_LRS' }
      }
    }
    osProfile: {
      computerName: vmHostname
      adminUsername: adminUsername
      linuxConfiguration: {
        disablePasswordAuthentication: true
        provisionVMAgent: true
        ssh: { publicKeys: [{ path: '/home/${adminUsername}/.ssh/authorized_keys', keyData: provisioningPublicKey }] }
      }
    }
    securityProfile: {
      securityType: 'TrustedLaunch'
      uefiSettings: { secureBootEnabled: true, vTpmEnabled: true }
    }
    networkProfile: { networkInterfaces: [{ id: nic.id, properties: { deleteOption: 'Detach' } }] }
  }
}

output publicIPv4 string = ip.properties.ipAddress
