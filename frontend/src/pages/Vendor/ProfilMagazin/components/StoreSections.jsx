import React, { Suspense, lazy } from "react";
import TabsNav from "./TabsNav.jsx";
import AboutSection from "./AboutSection";
import TraderInfoSection from "./TraderInfoSection.jsx";
import StoreCategoryFilter from "../../../../features/storeCategories/StoreCategoryFilter.jsx";
import { useStoreCategoryFilter } from "../../../../features/storeCategories/useStoreCategoryFilter.js";

const ReviewsSection = lazy(() => import("./ReviewsSection.jsx"));
const ProductList = lazy(() => import("./ProductList"));

export default function StoreSections({
  serviceId,
  storeSlug = "",
  tabs,
  activeTab,
  onJump,
  showAboutSection,
  aboutRef,
  infoRef,
  productsRef,
  reviewsRef,
  aboutText,
  traderStatus,
  traderStatusLabel,
  isOwner,
  editAbout,
  aboutDraft,
  onToggleEditAbout,
  onChangeAbout,
  onSaveAbout,
  savingAbout,
  products,
  viewMode,
  favorites,
  navigate,
  handleAddProduct,
  productsCacheT,
  openEditProduct,
  categories,
  rating,
  revState,
  me,
  changeQueryFromUI,
  onSubmitUserReview,
  onHelpful,
  onReport,
  onVendorReply,
  onDeleteUserReview,
  onVendorDeleteReply,
}) {
  // categoriile individuale (doar magazine din marketplace cu Pro / Business; altfel nimic afișat)
  const categoryFilter = useStoreCategoryFilter(storeSlug);
  const shownProducts = categoryFilter.filtering ? categoryFilter.products || [] : products;
  return (
    <>
      <TabsNav items={tabs} activeKey={activeTab} onJump={onJump} />

      {showAboutSection && (
        <section
          id="despre"
          ref={aboutRef}
          data-tab-key="despre"
          className="sectionAnchorPad"
        >
          <AboutSection
            aboutText={aboutText}
            canEdit={isOwner}
            editAbout={editAbout}
            aboutDraft={aboutDraft}
            onToggleEditAbout={onToggleEditAbout}
            onChangeAbout={onChangeAbout}
            onSaveAbout={onSaveAbout}
            savingAbout={savingAbout}
          />
        </section>
      )}

      <section
        id="informatii"
        ref={infoRef}
        data-tab-key="informatii"
        className="sectionAnchorPad"
      >
        <TraderInfoSection
          traderStatus={traderStatus}
          traderStatusLabel={traderStatusLabel}
        />
      </section>

      <section
        id="produse"
        ref={productsRef}
        data-tab-key="produse"
        className="sectionAnchorPad"
      >
        <Suspense
          fallback={<div style={{ padding: 12 }}>Se încarcă produsele…</div>}
        >
          {/* meniul de categorii (Pro / Business); fără categorii publice: doar lista, aspectul standard */}
          <StoreCategoryFilter filter={categoryFilter}>
          {categoryFilter.filtering && categoryFilter.status === "loading" ? (
            <p role="status" style={{ padding: 12 }}>Se încarcă produsele…</p>
          ) : categoryFilter.filtering && categoryFilter.status === "ready" && !shownProducts.length ? (
            <p style={{ padding: 12 }}>Nu există încă produse în această categorie.</p>
          ) : categoryFilter.filtering && categoryFilter.status === "error" ? (
            <p role="alert" style={{ padding: 12 }}>Nu am putut încărca produsele categoriei. Încearcă din nou.</p>
          ) : (
          <ProductList
            products={shownProducts}
            isOwner={isOwner}
            viewMode={viewMode}
            favorites={favorites}
            navigate={navigate}
            onAddFirstProduct={handleAddProduct}
            productsCacheT={productsCacheT}
            onEditProduct={openEditProduct}
            categories={categories}
          />
          )}
          </StoreCategoryFilter>
        </Suspense>
      </section>

      <section
        id="recenzii"
        ref={reviewsRef}
        data-tab-key="recenzii"
        className="sectionAnchorPad"
      >
        <Suspense fallback={<div>Se încarcă recenziile…</div>}>
          <ReviewsSection
            serviceId={serviceId}
            rating={revState.stats?.avg ?? rating}
            reviews={revState.items}
            totalCount={revState.total}
            stats={revState.stats}
            canWrite={viewMode !== "vendor" && !!me}
            isVendorView={viewMode === "vendor"}
            me={me}
            onSubmit={onSubmitUserReview}
            onHelpful={onHelpful}
            onReport={onReport}
            onChangeQuery={changeQueryFromUI}
            onVendorReply={onVendorReply}
            onUserDeleteReview={onDeleteUserReview}
            onVendorDeleteReply={onVendorDeleteReply}
          />
        </Suspense>
      </section>
    </>
  );
}