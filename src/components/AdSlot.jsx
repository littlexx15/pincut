import React, { useEffect } from 'react';

const ADSENSE_CLIENT = import.meta.env.VITE_ADSENSE_CLIENT || '';

/**
 * Clean, non-intrusive Google AdSense slot.
 * Renders nothing until VITE_ADSENSE_CLIENT and slotId are configured,
 * keeping the UI spotless before AdSense approval.
 */
export default function AdSlot({ slotId, format = 'auto', className = '' }) {
  useEffect(() => {
    if (!ADSENSE_CLIENT || !slotId) return;
    try {
      (window.adsbygoogle = window.adsbygoogle || []).push({});
    } catch {
      // Ignore duplicate push in strict dev mode
    }
  }, [slotId]);

  if (!ADSENSE_CLIENT || !slotId) {
    return null;
  }

  return (
    <div
      className={`overflow-hidden rounded-2xl border border-[#E5E5E0] bg-white/70 flex items-center justify-center ${className}`}
    >
      <ins
        className="adsbygoogle block w-full"
        data-ad-client={ADSENSE_CLIENT}
        data-ad-slot={slotId}
        data-ad-format={format}
        data-full-width-responsive="true"
      />
    </div>
  );
}
