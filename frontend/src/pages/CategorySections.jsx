
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { addToCart, getPlants } from "../services/api";
import CategoryBannerSlideshow from "../components/CategoryBannerSlideshow";
const localProductImages = {
  "Terracotta Pot": "/category-banners/pots/pot_a.jpeg",
  "Ceramic Planter": "/category-banners/pots/pot_b.jpeg",
  "Self-Watering Pot": "/category-banners/pots/pot_c.jpeg",
  "Hanging Planter": "/category-banners/pots/pot_d.jpeg",
};
const sections = [
  {
    id: "plants",
    title: "Popular Plants",
    eyebrow: "OUR PLANTS",
    categories: [
      "Indoor Plants",
      "Tropical Plants",
      "Succulents",
      "Flowering Plants",
    ],
    link: "/plants",
    bannerText: "Bring nature into your home",
  },
  {
    id: "pots",
    title: "Plant Pots",
    eyebrow: "POTS & PLANTERS",
    categories: ["Plant Pots"],
    link: "/pots",
    bannerText: "Beautiful homes for your plants",
  },
  {
    id: "soil",
    title: "Soil & Growing Medium",
    eyebrow: "HEALTHY GROWTH",
    categories: ["Soil"],
    link: "/soil",
    bannerText: "Give your plants a healthy foundation",
  },
  {
    id: "fertilisers",
    title: "Plant Fertilisers",
    eyebrow: "PLANT NUTRITION",
    categories: ["Fertilisers"],
    link: "/fertilisers",
    bannerText: "Nourish every growing leaf",
  },
  {
    id: "seeds",
    title: "Seeds",
    eyebrow: "GROW FROM SEED",
    categories: ["Seeds"],
    link: "/seeds",
    bannerText: "Start something beautiful",
  },
  {
    id: "garden-tools",
    title: "Garden Tools",
    eyebrow: "GARDEN ESSENTIALS",
    categories: ["Garden Tools"],
    link: "/garden-tools",
    bannerText: "Everything your garden needs",
  },
  {
    id: "watering",
    title: "Watering Essentials",
    eyebrow: "KEEP PLANTS HYDRATED",
    categories: ["Watering"],
    link: "/watering",
    bannerText: "Keep your garden fresh and healthy",
  },
  {
    id: "pest-control",
    title: "Pest Control",
    eyebrow: "PLANT PROTECTION",
    categories: ["Pest Control"],
    link: "/pest-control",
    bannerText: "Protect your green space",
  },
  {
    id: "gardening-decor",
    title: "Gardening Decor",
    eyebrow: "STYLE YOUR GREEN SPACE",
    categories: ["Gardening Decor"],
    link: "/gardening-decor",
    bannerText: "Make your garden your own",
  },
];
const navigationCategories = [
  { id: "plants", name: "Plants", icon: "🌿", link: "/plants" },
  { id: "pots", name: "Pots", icon: "🪴", link: "/pots" },
  { id: "soil", name: "Soil", icon: "🌱", link: "/soil" },
  { id: "fertilisers", name: "Fertilisers", icon: "🌾", link: "/fertilisers" },
  { id: "seeds", name: "Seeds", icon: "🌰", link: "/seeds" },
  { id: "garden-tools", name: "Garden Tools", icon: "🛠️", link: "/garden-tools" },
  { id: "watering", name: "Watering", icon: "💧", link: "/watering" },
  { id: "pest-control", name: "Pest Control", icon: "🐛", link: "/pest-control" },
  { id: "gardening-decor", name: "Gardening Decor", icon: "🏡", link: "/gardening-decor" },
];
const wateringToolGuides = {
  "Watering Can": {
    use: "Fill with clean water and pour gently around the base of each plant.",
    cleaning: "Rinse the inside and remove dirt from the spout.",
    maintenance: "Check the handle and spout for cracks or leaks.",
    storage: "Empty after use and store in a clean, dry place.",
  },
  "Garden Spray Bottle": {
    use: "Fill with water and use the spray nozzle to gently mist suitable plants.",
    cleaning: "Rinse the bottle and nozzle regularly to prevent blockages.",
    maintenance: "Check the trigger and nozzle for leaks or clogging.",
    storage: "Empty when needed and store away from direct sunlight.",
  },
  "Garden Hose Pipe": {
    use: "Connect to a water supply and direct water towards the soil around plants.",
    cleaning: "Drain remaining water and wipe off dirt when necessary.",
    maintenance: "Check for cracks, leaks and damaged connections.",
    storage: "Coil loosely and keep away from sharp objects and direct sunlight.",
  },
  "Adjustable Hose Nozzle": {
    use: "Attach to a compatible hose and adjust the spray pattern for your watering needs.",
    cleaning: "Rinse the nozzle and remove debris from its openings.",
    maintenance: "Check the connection and spray adjustment mechanism.",
    storage: "Disconnect and store in a dry place.",
  },
  "Drip Irrigation Kit": {
    use: "Connect the kit according to its instructions and position drippers near plant roots.",
    cleaning: "Flush the lines periodically and clean clogged drippers.",
    maintenance: "Check tubing, connectors and drippers for leaks or blockages.",
    storage: "Drain and protect components when not in use.",
  },
  "Self-Watering Spikes": {
    use: "Insert the spike into the soil and connect it to a compatible water container as instructed.",
    cleaning: "Remove soil deposits and rinse the spike regularly.",
    maintenance: "Check for blockages and cracks.",
    storage: "Clean, dry and store safely when not in use.",
  },
};
const gardenToolGuides = {
  "Garden Hand Trowel": {
    use: "Use it to dig small holes, transplant seedlings and move soil into pots.",
    cleaning: "Remove soil after every use. Wash the blade when needed and dry it thoroughly.",
    maintenance: "Check the handle and blade regularly. Keep the blade sharp and free from rust.",
    storage: "Store in a dry place, preferably hanging or with the blade protected.",
  },
  "Pruning Shears": {
    use: "Use them to trim small stems, remove dead leaves and prune suitable branches.",
    cleaning: "Wipe the blades after use. Remove plant sap and dry the blades.",
    maintenance: "Keep the blades sharp and check the spring and locking mechanism.",
    storage: "Close and lock the blades before storing in a dry, safe place.",
  },
  "Garden Hand Fork": {
    use: "Use it to loosen compact soil, aerate small areas and mix compost into the soil.",
    cleaning: "Remove soil from between the prongs and dry after cleaning.",
    maintenance: "Check the prongs and handle for bending, rust or damage.",
    storage: "Keep it dry and store with the prongs protected.",
  },
  "Gardening Gloves": {
    use: "Wear them while handling soil, plants and gardening tools to protect your hands.",
    cleaning: "Follow the glove material's washing instructions. Allow them to dry completely.",
    maintenance: "Check regularly for holes, loose stitching and worn areas.",
    storage: "Keep them clean and dry, away from direct sunlight and moisture.",
  },
  "Hand Weeder": {
    use: "Use it to loosen soil around weeds and remove weeds along with their roots.",
    cleaning: "Remove soil and plant residue after every use. Dry the tool thoroughly.",
    maintenance: "Check the working edge and handle for damage or rust.",
    storage: "Store in a dry place with the working edge protected.",
  },
  "Garden Tool Set": {
    use: "Use the included tools for common gardening tasks such as digging, loosening soil and transplanting.",
    cleaning: "Clean each tool separately after use and dry all parts thoroughly.",
    maintenance: "Inspect handles, joints and working edges regularly.",
    storage: "Keep the complete set organised in a dry storage area.",
  },
};
const plantCareGuides = {
  "Snake Plant": {
    watering: "Water when the soil has dried out completely. Avoid overwatering.",
    sunlight: "Prefers indirect light but can tolerate low-light conditions.",
    soil: "Use well-draining cactus or succulent potting mix.",
    fertiliser: "Feed with a balanced houseplant fertiliser during the growing season, sparingly.",
    temperature: "Prefers 18–30°C. Protect from cold drafts.",
    humidity: "Normal indoor humidity is suitable.",
  },
  "Monstera": {
    watering: "Water when the top 2–5 cm of soil feels dry.",
    sunlight: "Provide bright, indirect sunlight. Avoid harsh direct afternoon sun.",
    soil: "Use a well-draining, airy potting mix with organic matter.",
    fertiliser: "Feed with balanced liquid fertiliser during spring and summer.",
    temperature: "Prefers 18–30°C.",
    humidity: "Enjoys moderate to high humidity.",
  },
  "Aloe Vera": {
    watering: "Water deeply only when the soil has dried out completely.",
    sunlight: "Provide bright light and several hours of gentle sunlight.",
    soil: "Use a fast-draining cactus or succulent mix.",
    fertiliser: "Use a diluted succulent fertiliser sparingly during the growing season.",
    temperature: "Prefers 18–27°C. Protect from frost.",
    humidity: "Prefers dry conditions and normal indoor humidity.",
  },
  "Peace Lily": {
    watering: "Water when the top layer of soil feels dry. Do not leave the pot standing in water.",
    sunlight: "Prefers medium to bright indirect sunlight.",
    soil: "Use rich, well-draining potting soil.",
    fertiliser: "Feed with diluted balanced houseplant fertiliser during the growing season.",
    temperature: "Prefers 18–29°C. Protect from cold drafts.",
    humidity: "Prefers moderate to high humidity.",
  },
  "ZZ Plant": {
    watering: "Allow the soil to dry completely before watering again.",
    sunlight: "Grows well in indirect light and tolerates low-light conditions.",
    soil: "Use a well-draining potting mix.",
    fertiliser: "Feed lightly with balanced fertiliser during spring and summer.",
    temperature: "Prefers 18–30°C.",
    humidity: "Normal indoor humidity is suitable.",
  },
  "Areca Palm": {
    watering: "Keep the soil lightly moist but not soggy. Water when the top layer begins to dry.",
    sunlight: "Provide bright, indirect sunlight. Avoid harsh direct afternoon sun.",
    soil: "Use a rich, well-draining potting mix.",
    fertiliser: "Feed with palm fertiliser during the growing season according to its label.",
    temperature: "Prefers 18–29°C. Protect from cold drafts.",
    humidity: "Prefers moderate to high humidity.",
  },
};

function CategorySections({
  selectedCategory,
  onCartUpdate,
  searchQuery = "",
}) {
  const [plants, setPlants] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const [cartError, setCartError] = useState("");
  const [busyPlant, setBusyPlant] = useState(null);
  const [infoPlant, setInfoPlant] = useState(null);
  const infoGuide = infoPlant
  ? wateringToolGuides[infoPlant.name] ||
    gardenToolGuides[infoPlant.name] ||
    plantCareGuides[infoPlant.name]
  : null;

  useEffect(() => {
    const loadPlants = async () => {
      try {
        const data = await getPlants();
        setPlants(data);
      } catch (error) {
        setLoadError(error.message || "Unable to load products.");
      } finally {
        setLoading(false);
      }
    };

    loadPlants();
  }, []);

  const handleAddToCart = async (plant) => {
    const token = localStorage.getItem("token");

    setMessage("");
    setCartError("");

    if (!token) {
      setCartError("Please log in to add products to your cart.");
      return;
    }

    try {
      setBusyPlant(plant.id);

      await addToCart(plant.id, 1, token);

      if (onCartUpdate) {
        await onCartUpdate();
      }

      setMessage(`${plant.name} added to your cart!`);
    } catch (error) {
      setCartError(error.message || "Unable to add product to cart.");
    } finally {
      setBusyPlant(null);
    }
  };

  if (loading) {
    return <p className="plants-message">Loading products...</p>;
  }

  if (loadError) {
    return (
      <p className="plants-message">
        Failed to load products: {loadError}
      </p>
    );
  }
  const orderedSections = sections.filter(
  (section) => section.id === selectedCategory
);

    return (
  <div className="category-sections-page">
    {infoPlant && (
  <div
    className="watering-info-overlay"
    onClick={() => setInfoPlant(null)}
  >
    <div
      className="watering-info-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="watering-info-title"
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="watering-info-close"
        onClick={() => setInfoPlant(null)}
        aria-label="Close information"
      >
        ×
      </button>

      <h2 id="watering-info-title">{infoPlant.name}</h2>

      {infoGuide && (
  plantCareGuides[infoPlant.name] ? (
    <>
      <h3>Watering</h3>
      <p>{infoGuide.watering}</p>

      <h3>Sunlight</h3>
      <p>{infoGuide.sunlight}</p>

      <h3>Soil</h3>
      <p>{infoGuide.soil}</p>

      <h3>Fertiliser</h3>
      <p>{infoGuide.fertiliser}</p>

      <h3>Temperature</h3>
      <p>{infoGuide.temperature}</p>

      <h3>Humidity</h3>
      <p>{infoGuide.humidity}</p>
    </>
  ) : (
    <>
      <h3>How to use</h3>
      <p>{infoGuide.use}</p>

      <h3>Cleaning</h3>
      <p>{infoGuide.cleaning}</p>

      <h3>Maintenance</h3>
      <p>{infoGuide.maintenance}</p>

      <h3>Storage</h3>
      <p>{infoGuide.storage}</p>
    </>
  )
)}
    </div>
  </div>
)}
    {orderedSections.map((section) => (
  <CategoryBannerSlideshow key={section.id} section={section} />
))}
        <section className="categories-section">
  <div className="categories-list">
    {navigationCategories.map((category) => (
      <Link
        to={category.link}
        className={`category-item ${
          category.id === selectedCategory ? "active-category-item" : ""
        }`}
        key={category.id}
        aria-current={
          category.id === selectedCategory ? "page" : undefined
        }
      >
        <div className="category-circle">
          <span>{category.icon}</span>
        </div>
        <p>{category.name}</p>
      </Link>
    ))}
  </div>
</section>
      {message && (
        <p className="cart-success-message" role="status">
          {message}
        </p>
      )}

      {cartError && (
        <p className="cart-error-message" role="alert">
          {cartError}
        </p>
      )}

      {orderedSections.map((section) => {
        const sectionProducts = plants
          .filter((plant) =>
            section.categories.includes(plant.category)
          )
          .filter((plant) =>
            plant.name
              .toLowerCase()
              .includes(searchQuery.trim().toLowerCase())
          )
          .slice(0, 6);

        const isSelected = section.id === selectedCategory;

        return (
          <section
            className={`popular-plants-section category-section ${
              isSelected ? "selected-category-section" : ""
            }`}
            key={section.id}
          >
            <div className="section-heading">
              <div>
                <p className="section-eyebrow">{section.eyebrow}</p>
                <h2>{section.title}</h2>
              </div>

              <Link to={section.link} className="view-all">
                View All →
              </Link>
            </div>

            {sectionProducts.length === 0 ? (
              <p>
                {searchQuery.trim()
                  ? "No matching products in this section."
                  : "No products available in this section."}
              </p>
            ) : (
              <div className="plant-grid">
                {sectionProducts.map((plant) => (
                  <article className="home-plant-card" key={plant.id}>
                    <div className="home-plant-image-wrapper">
                      {localProductImages[plant.name] || plant.image_url ? (
                        <img
                          src={localProductImages[plant.name] || plant.image_url}
                          alt={plant.name}
                          className="home-plant-image"
                        />
                      ) : (
                        <div className="product-image-placeholder">
                          Image coming soon
                        </div>
                      )}

                      <span className="stock-badge">
                        {plant.stock > 0 ? "In Stock" : "Out of Stock"}
                      </span>
                    </div>

                    <div className="home-plant-info">
                      <h3>{plant.name}</h3>

                      <div className="home-plant-price-row">
  <p className="home-plant-price">
    ₹{plant.price}
  </p>

  {(
  section.id === "watering" ||
  section.id === "garden-tools" ||
  section.id === "plants"
) && (
    <button
      type="button"
      className="watering-info-button"
      onClick={() => setInfoPlant(plant)}
    >
      Info
    </button>
  )}
</div>
                    <p className="home-plant-stock">
                        Stock: {plant.stock}
                      </p>
                      <button
                        type="button"
                        className="add-cart-button"
                        onClick={() => handleAddToCart(plant)}
                        disabled={
                          plant.stock < 1 || busyPlant === plant.id
                        }
                      >
                        {busyPlant === plant.id
                          ? "Adding..."
                          : plant.stock < 1
                            ? "Out of Stock"
                            : "Add to Cart"}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

export default CategorySections;
