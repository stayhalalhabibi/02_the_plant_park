import { useEffect, useState } from "react";

const categoryImages = {
  plants: [
    "/category-banners/plants/6.png",
    "/category-banners/plants/6_a.png",
    "/category-banners/plants/7.png",
    "/category-banners/plants/8.png",
    "/category-banners/plants/9.png",
    "/category-banners/plants/10.png",
  ],
  pots: [
    "/category-banners/pots/pot_a.jpeg",
    "/category-banners/pots/pot_b.jpeg",
    "/category-banners/pots/pot_c.jpeg",
    "/category-banners/pots/pot_d.jpeg",
  ],
};

function CategoryBannerSlideshow({ section }) {
  const images = categoryImages[section.id] || [];
  const [currentSlide, setCurrentSlide] = useState(0);
  const activeSlide = images.length ? currentSlide % images.length : 0;

  const interval = section.id === "plants" ? 3000 : 4000;

  useEffect(() => {

    if (images.length <= 1) return;

    const timer = setInterval(() => {
      setCurrentSlide((previous) => (previous + 1) % images.length);
    }, interval);

    return () => clearInterval(timer);
  }, [section.id, images.length, interval]);

  return (
    <div className="category-banner-slideshow">
      {images.length > 0 ? (
        <img
          src={images[activeSlide]}
          alt={`${section.title} banner ${activeSlide + 1}`}
          className="category-banner-image"
        />
      ) : null}

      <div className="category-banner-overlay">
        <div className="category-banner-content">
          <p>{section.eyebrow}</p>
          <h2>{section.bannerText}</h2>
        </div>
      </div>

      {images.length > 1 && (
        <div className="category-banner-dots">
          {images.map((image, index) => (
            <button
              key={image}
              type="button"
              className={activeSlide === index ? "active" : ""}
              onClick={() => setCurrentSlide(index)}
              aria-label={`Show slide ${index + 1}`}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default CategoryBannerSlideshow;