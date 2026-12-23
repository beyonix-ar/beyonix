import { HomeAnnouncementBar } from "@/components/announcement-bar"
import { HomeClient } from "@/components/home-client"
import { getAnnouncementBar, withoutExpiringAnnouncements } from "@/lib/announcements/announcements-server"
import { getStorefrontFlags } from "@/lib/shipping/multicarrier/flags"
import { getHomeCampaign } from "@/lib/banners/home-campaign-server"
import { getFeaturedProduct } from "@/lib/supabase/queries/store-server"

export const revalidate = 60

export default async function HomePage() {
  const [featuredResult, homeCampaign, announcementBar] = await Promise.all([
    getFeaturedProduct().then(
      (product) => product,
      (error: unknown) => {
        console.error("Error cargando el producto destacado del Home:", error)
        return null
      },
    ),
    // Nunca lanza: sin lectura confiable, el Home sigue sin campaña.
    getHomeCampaign(),
    // Nunca lanza; con la bandera apagada no lee nada.
    getAnnouncementBar(),
  ])

  return (
    <main className="min-h-screen beyonix-home-bg">
      {getStorefrontFlags().announcementBar ? <HomeAnnouncementBar initial={withoutExpiringAnnouncements(announcementBar)} /> : null}
      <HomeClient featuredProduct={featuredResult} homeCampaign={homeCampaign} />
    </main>
  )
}
