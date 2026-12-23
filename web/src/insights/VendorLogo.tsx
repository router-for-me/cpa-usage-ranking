import type { Locale } from '../i18n'
import { classifyModelVendor, formatVendorLabel, type VendorMeta } from './vendors'

interface VendorLogoProps {
  vendor: VendorMeta
  size?: number
  label?: string
}

export function VendorLogo({ vendor, size = 16, label }: VendorLogoProps) {
  // MiMo 的双行字标需要更大的图框。旁边已有厂商名称时，图标只作装饰。
  const dimension = vendor.id === 'xiaomi' ? size + 4 : size
  return (
    <img
      className="insights-vendor-logo"
      data-monochrome={vendor.monochrome ? 'true' : undefined}
      data-dark-lift={vendor.darkLift ? 'true' : undefined}
      src={vendor.logo}
      width={dimension}
      height={dimension}
      alt={label ?? ''}
      title={label}
    />
  )
}

export function ModelLogo({ model, locale }: { model: string; locale: Locale }) {
  const vendor = classifyModelVendor(model)
  return <VendorLogo vendor={vendor} label={formatVendorLabel(vendor, locale)} />
}
